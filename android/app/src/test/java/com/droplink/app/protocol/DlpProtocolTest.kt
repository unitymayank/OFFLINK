package com.droplink.app.protocol

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream

class DlpProtocolTest {
    @Test
    fun versionCompatibility_checksMajorVersion() {
        assertTrue(DlpProtocol.isCompatibleVersion("1.0"))
        assertTrue(DlpProtocol.isCompatibleVersion("1.7"))
        assertFalse(DlpProtocol.isCompatibleVersion("2.0"))
        assertFalse(DlpProtocol.isCompatibleVersion("1"))
        assertFalse(DlpProtocol.isCompatibleVersion("bad"))
    }

    @Test
    fun binaryChunkFrame_roundTripsAccurately() {
        val payload = byteArrayOf(10, 20, 30, 40, -1, 127)
        val encoded = DlpProtocol.encodeChunkFrame(2, 65536L, payload, payload.size, true)
        val decoded = DlpProtocol.decodeChunkFrame(encoded)
        assertNotNull(decoded)
        assertEquals(2, decoded!!.fileIndex)
        assertEquals(65536L, decoded.byteOffset)
        assertTrue(decoded.isLastChunk)
        assertArrayEquals(payload, decoded.payload)
    }

    @Test
    fun decodeChunkFrame_rejectsOverflowLength() {
        val header = java.nio.ByteBuffer.allocate(DlpProtocol.BINARY_HEADER_BYTES)
            .order(java.nio.ByteOrder.BIG_ENDIAN)
            .putInt(DlpProtocol.BINARY_MAGIC)
            .putInt(0)
            .putLong(0L)
            .putInt(Int.MAX_VALUE)
            .putInt(0)
            .array()
        assertNull(DlpProtocol.decodeChunkFrame(header))
    }

    @Test
    fun sanitizeFileName_blocksTraversalAndReservedNames() {
        assertEquals("passwd", DlpProtocol.sanitizeFileName("../../etc/passwd"))
        assertEquals("_CON.txt", DlpProtocol.sanitizeFileName("CON.txt"))
        assertEquals("file", DlpProtocol.sanitizeFileName("../.."))
    }

    @Test
    fun resolveDuplicateFileName_appendsCounter() {
        val existing = mutableSetOf<String>()
        assertEquals("photo.png", DlpProtocol.resolveDuplicateFileName("photo.png", existing))
        assertEquals("photo (1).png", DlpProtocol.resolveDuplicateFileName("photo.png", existing))
        assertEquals("photo (2).png", DlpProtocol.resolveDuplicateFileName("photo.png", existing))
    }

    @Test
    fun streamingSha256_matchesNistVectorForAbc() {
        val hash = DlpProtocol.computeStreamingSha256(ByteArrayInputStream("abc".toByteArray()))
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", hash)
    }
}
