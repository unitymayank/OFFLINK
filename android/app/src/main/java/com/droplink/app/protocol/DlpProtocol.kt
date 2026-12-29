package com.droplink.app.protocol

import org.json.JSONObject
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/**
 * Shared DropLink Protocol (DLP v1.0) implementation matching web/src/protocol/dlp.ts.
 */
object DlpProtocol {
    const val VERSION = "1.0"
    const val MAJOR_VERSION = 1
    const val CHUNK_SIZE_BYTES = 64 * 1024 // 64 KiB
    const val BINARY_HEADER_BYTES = 24
    const val BINARY_MAGIC = 0x444C5031 // "DLP1"
    const val FLAG_LAST_CHUNK = 0x01

    val MESSAGE_TYPES = setOf(
        "DISCOVER",
        "DEVICE_INFO",
        "PAIR_REQUEST",
        "PAIR_APPROVED",
        "PAIR_REJECTED",
        "TRANSFER_OFFER",
        "TRANSFER_ACCEPT",
        "TRANSFER_REJECT",
        "TRANSFER_START",
        "FILE_METADATA",
        "FILE_CHUNK",
        "TRANSFER_PROGRESS",
        "TRANSFER_PAUSE",
        "TRANSFER_RESUME",
        "TRANSFER_CANCEL",
        "TRANSFER_VERIFY",
        "TRANSFER_COMPLETE",
        "TRANSFER_ERROR",
        "SESSION_CLOSE"
    )

    private val WINDOWS_RESERVED = Regex("^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\\..*)?$", RegexOption.IGNORE_CASE)

    data class Envelope(
        val version: String,
        val type: String,
        val sessionId: String,
        val senderId: String,
        val receiverId: String?,
        val timestamp: Long,
        val payload: JSONObject
    ) {
        fun toJsonString(): String {
            return JSONObject().apply {
                put("version", version)
                put("type", type)
                put("sessionId", sessionId)
                put("senderId", senderId)
                if (receiverId != null) put("receiverId", receiverId)
                put("timestamp", timestamp)
                put("payload", payload)
            }.toString()
        }
    }

    data class ChunkFrame(
        val fileIndex: Int,
        val byteOffset: Long,
        val isLastChunk: Boolean,
        val payload: ByteArray
    )

    private val VERSION_PATTERN = Regex("^\\d+\\.\\d+")

    fun isCompatibleVersion(remoteVersion: String): Boolean {
        val trimmed = remoteVersion.trim()
        if (!VERSION_PATTERN.containsMatchIn(trimmed)) return false
        val major = trimmed.substringBefore('.').toIntOrNull() ?: return false
        return major == MAJOR_VERSION
    }

    fun parseEnvelope(raw: String): Result<Envelope> {
        return runCatching {
            val obj = JSONObject(raw)
            val version = obj.getString("version")
            require(isCompatibleVersion(version)) { "Incompatible protocol version: $version" }
            val type = obj.getString("type")
            require(MESSAGE_TYPES.contains(type)) { "Unsupported message type: $type" }
            val sessionId = obj.getString("sessionId")
            require(sessionId.isNotBlank()) { "Missing sessionId" }
            val senderId = obj.getString("senderId")
            require(senderId.isNotBlank()) { "Missing senderId" }
            val receiverId = if (obj.has("receiverId") && !obj.isNull("receiverId")) {
                obj.getString("receiverId")
            } else null
            val timestamp = obj.optLong("timestamp", System.currentTimeMillis())
            val payload = obj.getJSONObject("payload")
            Envelope(version, type, sessionId, senderId, receiverId, timestamp, payload)
        }
    }

    fun encodeChunkFrame(
        fileIndex: Int,
        byteOffset: Long,
        payload: ByteArray,
        payloadLength: Int,
        isLastChunk: Boolean,
        reuseBuffer: ByteArray? = null
    ): ByteArray {
        val total = BINARY_HEADER_BYTES + payloadLength
        val out = if (reuseBuffer != null && reuseBuffer.size >= total) reuseBuffer else ByteArray(total)
        val bb = ByteBuffer.wrap(out, 0, total).order(ByteOrder.BIG_ENDIAN)
        bb.putInt(BINARY_MAGIC)
        bb.putInt(fileIndex)
        bb.putLong(byteOffset)
        bb.putInt(payloadLength)
        bb.putInt(if (isLastChunk) FLAG_LAST_CHUNK else 0)
        System.arraycopy(payload, 0, out, BINARY_HEADER_BYTES, payloadLength)
        return if (out.size == total) out else out.copyOf(total)
    }

    fun decodeChunkFrame(bytes: ByteArray): ChunkFrame? {
        if (bytes.size < BINARY_HEADER_BYTES) return null
        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN)
        if (bb.int != BINARY_MAGIC) return null
        val fileIndex = bb.int
        val byteOffset = bb.long
        val len = bb.int
        val flags = bb.int
        if (len < 0 || len > bytes.size - BINARY_HEADER_BYTES) return null
        val payload = bytes.copyOfRange(BINARY_HEADER_BYTES, BINARY_HEADER_BYTES + len)
        return ChunkFrame(
            fileIndex = fileIndex,
            byteOffset = byteOffset,
            isLastChunk = (flags and FLAG_LAST_CHUNK) != 0,
            payload = payload
        )
    }

    fun sanitizeFileName(raw: String): String {
        val cleanedControl = raw.replace(Regex("[\\u0000-\\u001f\\u007f]"), "")
        val base = cleanedControl.split('/', '\\')
            .filter { it.isNotBlank() && it != "." && it != ".." }
            .lastOrNull() ?: "file"
        val safe = base.replace(Regex("[<>:\"|?*]"), "_").trim()
        if (safe.isEmpty() || safe == "." || safe == "..") return "file"
        return if (WINDOWS_RESERVED.matches(safe)) "_$safe" else safe
    }

    fun resolveDuplicateFileName(name: String, existingLowercase: MutableSet<String>): String {
        val safe = sanitizeFileName(name)
        if (existingLowercase.add(safe.lowercase())) return safe
        val dot = safe.lastIndexOf('.')
        val stem = if (dot > 0) safe.substring(0, dot) else safe
        val ext = if (dot > 0) safe.substring(dot) else ""
        var n = 1
        while (!existingLowercase.add("$stem ($n)$ext".lowercase())) {
            n++
        }
        return "$stem ($n)$ext"
    }

    /** Flat-memory streaming SHA-256 using a single reusable 64 KiB buffer. */
    fun computeStreamingSha256(input: InputStream): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(CHUNK_SIZE_BYTES)
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            digest.update(buffer, 0, read)
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun formatBytes(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        var value = bytes.toDouble()
        var idx = 0
        while (value >= 1024.0 && idx < units.lastIndex) {
            value /= 1024.0
            idx++
        }
        return if (value >= 100 || idx == 0) "%.0f %s".format(value, units[idx])
        else "%.1f %s".format(value, units[idx])
    }
}
