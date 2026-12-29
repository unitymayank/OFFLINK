package com.droplink.app

import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.droplink.app.discovery.DiscoveredDevice
import com.droplink.app.discovery.NsdDiscoveryManager
import com.droplink.app.protocol.DlpProtocol
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

private val PrimaryBlue = Color(0xFF2563EB)
private val AccentAmber = Color(0xFFD97706)
private val SuccessGreen = Color(0xFF059669)
private val SurfaceBg = Color(0xFFF2F4F8)

enum class AppScreen(val label: String) {
    HOME("Home"),
    SEND("Send"),
    RECEIVE("Receive"),
    DISCOVER("Discover"),
    QR_PAIR("Pair"),
    ACTIVE("Active"),
    COMPLETE("Done"),
    HISTORY("History"),
    SETTINGS("Settings")
}

data class SelectedFileUi(
    val id: String,
    val uri: Uri,
    val name: String,
    val sizeBytes: Long,
    val sha256: String? = null
)

data class TransferHistoryUi(
    val id: String,
    val fileName: String,
    val peerName: String,
    val direction: String,
    val sizeBytes: Long,
    val status: String
)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        setContent {
            MaterialTheme(
                colorScheme = lightColorScheme(
                    primary = PrimaryBlue,
                    onPrimary = Color.White,
                    secondary = AccentAmber,
                    background = SurfaceBg,
                    surface = Color.White
                )
            ) {
                DropLinkApp()
            }
        }
    }
}

@Composable
private fun DropLinkApp() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var currentScreen by rememberSaveable { mutableStateOf(AppScreen.HOME) }
    var deviceName by rememberSaveable { mutableStateOf("${Build.MANUFACTURER} ${Build.MODEL}".trim()) }
    val deviceId = rememberSaveable { UUID.randomUUID().toString() }
    var signalingUrl by rememberSaveable { mutableStateOf("ws://192.168.1.100:8080") }
    var autoAccept by rememberSaveable { mutableStateOf(false) } // Disabled by default for security
    var statusBanner by remember { mutableStateOf<String?>(null) }

    val selectedFiles = remember { mutableStateListOf<SelectedFileUi>() }
    val nearbyDevices = remember { mutableStateListOf<DiscoveredDevice>() }
    val historyItems = remember { mutableStateListOf<TransferHistoryUi>() }
    var historyFilter by rememberSaveable { mutableStateOf("All") }
    var historyQuery by rememberSaveable { mutableStateOf("") }
    var isScanning by rememberSaveable { mutableStateOf(false) }
    var manualCode by rememberSaveable { mutableStateOf("") }
    val qrPayload = "DROPLINK:${deviceId.take(8)}:$deviceName"

    val nsdManager = remember {
        NsdDiscoveryManager(
            context = context.applicationContext,
            onDevicesChanged = { list ->
                nearbyDevices.clear()
                nearbyDevices.addAll(list)
            },
            onError = { err -> statusBanner = err }
        )
    }

    DisposableEffect(Unit) {
        onDispose { nsdManager.release() }
    }

    val filePickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        scope.launch(Dispatchers.IO) {
            val resolved = uris.mapNotNull { uri ->
                val meta = resolveUriMetadata(context, uri)
                meta?.let { SelectedFileUi(UUID.randomUUID().toString(), uri, it.first, it.second) }
            }
            withContext(Dispatchers.Main) {
                selectedFiles.addAll(resolved)
                if (resolved.isNotEmpty()) currentScreen = AppScreen.SEND
            }
        }
    }

    val topLevelTabs = listOf(AppScreen.HOME, AppScreen.SEND, AppScreen.RECEIVE, AppScreen.DISCOVER, AppScreen.SETTINGS)

    Scaffold(
        containerColor = SurfaceBg,
        contentWindowInsets = WindowInsets.safeDrawing,
        bottomBar = {
            NavigationBar(containerColor = Color.White.copy(alpha = 0.94f)) {
                topLevelTabs.forEach { tab ->
                    NavigationBarItem(
                        selected = currentScreen == tab,
                        onClick = { currentScreen = tab },
                        icon = {
                            Icon(
                                imageVector = when (tab) {
                                    AppScreen.HOME -> Icons.Rounded.Home
                                    AppScreen.SEND -> Icons.Rounded.UploadFile
                                    AppScreen.RECEIVE -> Icons.Rounded.Download
                                    AppScreen.DISCOVER -> Icons.Rounded.WifiFind
                                    else -> Icons.Rounded.Settings
                                },
                                contentDescription = tab.label
                            )
                        },
                        label = { Text(tab.label, maxLines = 1) }
                    )
                }
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding)
                .padding(horizontal = 16.dp)
        ) {
            Spacer(modifier = Modifier.height(12.dp))
            statusBanner?.let { msg ->
                Surface(
                    color = PrimaryBlue.copy(alpha = 0.1f),
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(msg, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                        IconButton(onClick = { statusBanner = null }) {
                            Icon(Icons.Rounded.Close, contentDescription = "Dismiss")
                        }
                    }
                }
                Spacer(modifier = Modifier.height(10.dp))
            }

            when (currentScreen) {
                AppScreen.HOME -> HomeScreen(
                    deviceName = deviceName,
                    recentCount = historyItems.size,
                    onSend = { currentScreen = AppScreen.SEND },
                    onReceive = { currentScreen = AppScreen.RECEIVE },
                    onDiscover = { currentScreen = AppScreen.DISCOVER },
                    onQrPair = { currentScreen = AppScreen.QR_PAIR },
                    onHistory = { currentScreen = AppScreen.HISTORY },
                    onSettings = { currentScreen = AppScreen.SETTINGS }
                )

                AppScreen.SEND -> SendScreen(
                    selectedFiles = selectedFiles,
                    onPickFiles = { filePickerLauncher.launch(arrayOf("*/*")) },
                    onRemoveFile = { id -> selectedFiles.removeAll { it.id == id } },
                    onClear = { selectedFiles.clear() },
                    onHashVerifyPreview = {
                        val snapshot = selectedFiles.toList()
                        scope.launch(Dispatchers.IO) {
                            val updated = snapshot.map { item ->
                                if (item.sha256 == null) {
                                    val digest = runCatching {
                                        context.contentResolver.openInputStream(item.uri)?.use { stream ->
                                            DlpProtocol.computeStreamingSha256(stream)
                                        }
                                    }.getOrNull()
                                    item.copy(sha256 = digest)
                                } else item
                            }
                            withContext(Dispatchers.Main) {
                                selectedFiles.clear()
                                selectedFiles.addAll(updated)
                                statusBanner = "Streaming SHA-256 computed with flat 64 KiB buffer."
                            }
                        }
                    },
                    onSelectReceiver = { currentScreen = AppScreen.QR_PAIR }
                )

                AppScreen.RECEIVE -> ReceiveScreen(
                    qrPayload = qrPayload,
                    onStartBroadcast = {
                        nsdManager.registerService(deviceName, 49152)
                        statusBanner = "Broadcasting _droplink._tcp. on local Wi-Fi."
                    },
                    onStopBroadcast = {
                        nsdManager.unregister()
                        statusBanner = "Stopped local discovery broadcast."
                    }
                )

                AppScreen.DISCOVER -> DiscoverScreen(
                    devices = nearbyDevices,
                    isScanning = isScanning,
                    onScan = {
                        isScanning = true
                        nsdManager.startDiscovery()
                    },
                    onStop = {
                        isScanning = false
                        nsdManager.stopDiscovery()
                    },
                    onQrPair = { currentScreen = AppScreen.QR_PAIR }
                )

                AppScreen.QR_PAIR -> PairScreen(
                    qrPayload = qrPayload,
                    manualCode = manualCode,
                    onManualCodeChange = { manualCode = it },
                    onConnect = {
                        if (manualCode.isBlank()) {
                            statusBanner = "Enter a 6-character code or DLP1 SDP packet."
                        } else {
                            statusBanner = "Connecting via signaling ($signalingUrl)…"
                        }
                    }
                )

                AppScreen.ACTIVE -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("No active transfer. Start one from Send or Receive.")
                }

                AppScreen.COMPLETE -> Column(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Icon(Icons.Rounded.CheckCircle, contentDescription = null, tint = SuccessGreen, modifier = Modifier.size(48.dp))
                    Spacer(Modifier.height(12.dp))
                    Text("Transfer verified & finalized", fontWeight = FontWeight.Bold)
                    Spacer(Modifier.height(12.dp))
                    Button(onClick = { currentScreen = AppScreen.HOME }) { Text("Back to Home") }
                }

                AppScreen.HISTORY -> HistoryScreen(
                    items = historyItems,
                    filter = historyFilter,
                    query = historyQuery,
                    onFilterChange = { historyFilter = it },
                    onQueryChange = { historyQuery = it },
                    onDelete = { id -> historyItems.removeAll { it.id == id } },
                    onClear = { historyItems.clear() }
                )

                AppScreen.SETTINGS -> SettingsScreen(
                    deviceName = deviceName,
                    deviceId = deviceId,
                    signalingUrl = signalingUrl,
                    autoAccept = autoAccept,
                    onDeviceNameChange = { deviceName = it },
                    onSignalingUrlChange = { signalingUrl = it },
                    onAutoAcceptChange = { autoAccept = it }
                )
            }
        }
    }
}

@Composable
private fun HomeScreen(
    deviceName: String,
    recentCount: Int,
    onSend: () -> Unit,
    onReceive: () -> Unit,
    onDiscover: () -> Unit,
    onQrPair: () -> Unit,
    onHistory: () -> Unit,
    onSettings: () -> Unit
) {
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(bottom = 24.dp)
    ) {
        item(key = "header", contentType = "header") {
            Column {
                Text("DropLink", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                Text(
                    "$deviceName · Direct P2P, zero cloud storage",
                    style = MaterialTheme.typography.bodyMedium,
                    color = Color(0xFF475569)
                )
            }
        }
        item(key = "primary_actions", contentType = "actions") {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                ActionCard("Send Files", Icons.Rounded.UploadFile, PrimaryBlue, Modifier.weight(1f), onSend)
                ActionCard("Receive Files", Icons.Rounded.Download, SuccessGreen, Modifier.weight(1f), onReceive)
            }
        }
        item(key = "secondary_actions", contentType = "actions") {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                ActionCard("Find Nearby", Icons.Rounded.WifiFind, PrimaryBlue, Modifier.weight(1f), onDiscover)
                ActionCard("QR Connect", Icons.Rounded.QrCode2, AccentAmber, Modifier.weight(1f), onQrPair)
            }
        }
        item(key = "history_summary", contentType = "card") {
            Surface(color = Color.White, shape = RoundedCornerShape(18.dp), modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier.padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Column {
                        Text("Transfer History", fontWeight = FontWeight.SemiBold)
                        Text("$recentCount local entries", style = MaterialTheme.typography.bodySmall, color = Color(0xFF64748B))
                    }
                    Row {
                        TextButton(onClick = onHistory) { Text("View All") }
                        TextButton(onClick = onSettings) { Text("Settings") }
                    }
                }
            }
        }
    }
}

@Composable
private fun ActionCard(
    title: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    tint: Color,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    Surface(
        onClick = onClick,
        color = Color.White,
        shape = RoundedCornerShape(20.dp),
        modifier = modifier.heightIn(min = 104.dp)
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(tint.copy(alpha = 0.12f)),
                contentAlignment = Alignment.Center
            ) {
                Icon(icon, contentDescription = null, tint = tint)
            }
            Text(title, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun SendScreen(
    selectedFiles: List<SelectedFileUi>,
    onPickFiles: () -> Unit,
    onRemoveFile: (String) -> Unit,
    onClear: () -> Unit,
    onHashVerifyPreview: () -> Unit,
    onSelectReceiver: () -> Unit
) {
    val totalBytes by remember(selectedFiles) { derivedStateOf { selectedFiles.sumOf { it.sizeBytes } } }
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Send Files", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = onPickFiles) { Text("Select Files") }
            OutlinedButton(onClick = onSelectReceiver) { Text("Select Receiver") }
        }
        if (selectedFiles.isEmpty()) {
            Surface(color = Color.White, shape = RoundedCornerShape(18.dp), modifier = Modifier.fillMaxWidth()) {
                Text(
                    "No files selected yet. Pick one or multiple files using Android Storage Access Framework.",
                    modifier = Modifier.padding(20.dp),
                    color = Color(0xFF64748B)
                )
            }
        } else {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("${selectedFiles.size} file(s) · ${DlpProtocol.formatBytes(totalBytes)}", fontWeight = FontWeight.SemiBold)
                TextButton(onClick = onClear) { Text("Clear") }
            }
            LazyColumn(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                items(
                    items = selectedFiles,
                    key = { it.id },
                    contentType = { "selected_file" }
                ) { file ->
                    Surface(color = Color.White, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
                        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Rounded.InsertDriveFile, contentDescription = null, tint = AccentAmber)
                            Spacer(Modifier.width(10.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(file.name, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                Text(
                                    buildString {
                                        append(DlpProtocol.formatBytes(file.sizeBytes))
                                        file.sha256?.let { append(" · SHA-256 ${it.take(10)}…") }
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF64748B)
                                )
                            }
                            IconButton(onClick = { onRemoveFile(file.id) }) {
                                Icon(Icons.Rounded.DeleteOutline, contentDescription = "Remove")
                            }
                        }
                    }
                }
            }
            OutlinedButton(onClick = onHashVerifyPreview, modifier = Modifier.fillMaxWidth()) {
                Text("Verify Streaming SHA-256")
            }
        }
    }
}

@Composable
private fun ReceiveScreen(qrPayload: String, onStartBroadcast: () -> Unit, onStopBroadcast: () -> Unit) {
    val qrBitmap by produceState<Bitmap?>(initialValue = null, key1 = qrPayload) {
        value = withContext(Dispatchers.Default) { generateQrBitmap(qrPayload, 440) }
    }
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        Text("Receive Files", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        Surface(color = Color.White, shape = RoundedCornerShape(20.dp)) {
            qrBitmap?.let {
                Image(bitmap = it.asImageBitmap(), contentDescription = "Pairing QR code", modifier = Modifier.padding(16.dp).size(220.dp))
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = onStartBroadcast) { Text("Start Receiving") }
            OutlinedButton(onClick = onStopBroadcast) { Text("Stop Receiving") }
        }
        Text(
            "Unknown devices always require your explicit approval before transfer starts.",
            style = MaterialTheme.typography.bodySmall,
            color = Color(0xFF64748B)
        )
    }
}

@Composable
private fun DiscoverScreen(
    devices: List<DiscoveredDevice>,
    isScanning: Boolean,
    onScan: () -> Unit,
    onStop: () -> Unit,
    onQrPair: () -> Unit
) {
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Nearby Devices", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = if (isScanning) onStop else onScan) {
                Text(if (isScanning) "Stop Scan" else "Scan Again")
            }
            OutlinedButton(onClick = onQrPair) { Text("QR Connect") }
        }
        if (devices.isEmpty()) {
            Surface(color = Color.White, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                Text(
                    if (isScanning) "Scanning local network (_droplink._tcp.)…" else "No nearby devices found yet. Tap Scan Again or use QR pairing.",
                    modifier = Modifier.padding(20.dp),
                    color = Color(0xFF64748B)
                )
            }
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(items = devices, key = { it.id }, contentType = { "device" }) { dev ->
                    Surface(color = Color.White, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
                        Row(modifier = Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Rounded.PhoneAndroid, contentDescription = null, tint = PrimaryBlue)
                            Spacer(Modifier.width(10.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(dev.name, fontWeight = FontWeight.SemiBold)
                                Text("${dev.hostAddress}:${dev.port}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF64748B))
                            }
                            Button(onClick = onQrPair) { Text("Connect") }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PairScreen(
    qrPayload: String,
    manualCode: String,
    onManualCodeChange: (String) -> Unit,
    onConnect: () -> Unit
) {
    val qrBitmap by produceState<Bitmap?>(initialValue = null, key1 = qrPayload) {
        value = withContext(Dispatchers.Default) { generateQrBitmap(qrPayload, 360) }
    }
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("QR & Manual Pairing", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        qrBitmap?.let {
            Surface(color = Color.White, shape = RoundedCornerShape(18.dp)) {
                Image(bitmap = it.asImageBitmap(), contentDescription = "Device QR", modifier = Modifier.padding(12.dp).size(180.dp))
            }
        }
        OutlinedTextField(
            value = manualCode,
            onValueChange = onManualCodeChange,
            label = { Text("6-character code or DLP1 SDP packet") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true
        )
        Button(onClick = onConnect, modifier = Modifier.fillMaxWidth()) { Text("Connect Peer") }
    }
}

@Composable
private fun HistoryScreen(
    items: List<TransferHistoryUi>,
    filter: String,
    query: String,
    onFilterChange: (String) -> Unit,
    onQueryChange: (String) -> Unit,
    onDelete: (String) -> Unit,
    onClear: () -> Unit
) {
    val filtered by remember(items, filter, query) {
        derivedStateOf {
            items.filter {
                (filter == "All" || it.direction.equals(filter, ignoreCase = true)) &&
                    (query.isBlank() || it.fileName.contains(query, ignoreCase = true) || it.peerName.contains(query, ignoreCase = true))
            }
        }
    }
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("Transfer History", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
            if (items.isNotEmpty()) TextButton(onClick = onClear) { Text("Clear All") }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("All", "Sent", "Received").forEach { tab ->
                FilterChip(selected = filter == tab, onClick = { onFilterChange(tab) }, label = { Text(tab) })
            }
        }
        OutlinedTextField(
            value = query,
            onValueChange = onQueryChange,
            label = { Text("Search file or device") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true
        )
        if (filtered.isEmpty()) {
            Text("No matching transfers.", color = Color(0xFF64748B))
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(items = filtered, key = { it.id }, contentType = { "history" }) { entry ->
                    Surface(color = Color.White, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
                        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(entry.fileName, fontWeight = FontWeight.SemiBold)
                                Text("${entry.direction} · ${entry.peerName} · ${DlpProtocol.formatBytes(entry.sizeBytes)}", style = MaterialTheme.typography.bodySmall)
                            }
                            IconButton(onClick = { onDelete(entry.id) }) {
                                Icon(Icons.Rounded.DeleteOutline, contentDescription = "Delete")
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsScreen(
    deviceName: String,
    deviceId: String,
    signalingUrl: String,
    autoAccept: Boolean,
    onDeviceNameChange: (String) -> Unit,
    onSignalingUrlChange: (String) -> Unit,
    onAutoAcceptChange: (Boolean) -> Unit
) {
    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Settings", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        OutlinedTextField(value = deviceName, onValueChange = onDeviceNameChange, label = { Text("Device Name") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(value = signalingUrl, onValueChange = onSignalingUrlChange, label = { Text("Signaling Server URL") }, modifier = Modifier.fillMaxWidth())
        Surface(color = Color.White, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
            Row(modifier = Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Auto Accept (known devices only)", fontWeight = FontWeight.SemiBold)
                    Text("Disabled by default for security", style = MaterialTheme.typography.bodySmall, color = Color(0xFF64748B))
                }
                Switch(checked = autoAccept, onCheckedChange = onAutoAcceptChange)
            }
        }
        Surface(color = Color.White, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Device ID: ${deviceId.take(16)}…", style = MaterialTheme.typography.bodySmall)
                Text("Protocol: DLP v${DlpProtocol.VERSION} · Streaming 64 KiB frames", style = MaterialTheme.typography.bodySmall)
                Text("Version: 1.0.0", style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

private fun resolveUriMetadata(context: android.content.Context, uri: Uri): Pair<String, Long>? {
    return runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val name = c.getString(0) ?: "file"
                val size = if (!c.isNull(1)) c.getLong(1) else 0L
                DlpProtocol.sanitizeFileName(name) to size
            } else null
        }
    }.getOrNull()
}

private fun generateQrBitmap(content: String, sizePx: Int): Bitmap? {
    return runCatching {
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, sizePx, sizePx)
        val pixels = IntArray(sizePx * sizePx)
        for (y in 0 until sizePx) {
            val rowOffset = y * sizePx
            for (x in 0 until sizePx) {
                pixels[rowOffset + x] = if (matrix.get(x, y)) android.graphics.Color.BLACK else android.graphics.Color.WHITE
            }
        }
        val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.RGB_565)
        bmp.setPixels(pixels, 0, sizePx, 0, 0, sizePx, sizePx)
        bmp
    }.getOrNull()
}
