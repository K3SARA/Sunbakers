package com.sunbakers.repbilling;

import android.Manifest;
import android.app.AlertDialog;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.util.Base64;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native printing for the Android app.
 *
 * Android WebView supports neither Web Bluetooth (navigator.bluetooth) nor window.print(),
 * so the web printing code cannot work inside the APK. This plugin provides:
 *  - Bluetooth Classic (SPP / RFCOMM) raw ESC/POS printing to paired thermal printers
 *  - A native paired-printer picker dialog
 *  - Android system printing (PrintManager) for HTML documents and for the current page
 */
@CapacitorPlugin(
    name = "ThermalPrinter",
    permissions = {
        @Permission(strings = { Manifest.permission.BLUETOOTH_CONNECT }, alias = "bluetooth")
    }
)
public class ThermalPrinterPlugin extends Plugin {
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final int WRITE_CHUNK_SIZE = 512;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    // Strong reference: the WebView must stay alive until the print framework has rendered it
    private WebView printWebView;

    // ---------------------------------------------------------------------
    // Permissions / adapter helpers
    // ---------------------------------------------------------------------

    private boolean missingConnectPermission() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED;
    }

    /** Returns true if permission is OK; otherwise requests it and returns false. */
    private boolean ensurePermission(PluginCall call, String callbackName) {
        if (missingConnectPermission()) {
            requestPermissionForAlias("bluetooth", call, callbackName);
            return false;
        }
        return true;
    }

    /** Returns an enabled adapter, or rejects the call and returns null. */
    private BluetoothAdapter requireAdapter(PluginCall call) {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null) {
            call.reject("This phone does not support Bluetooth.");
            return null;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off. Please turn on Bluetooth and try again.");
            return null;
        }
        return adapter;
    }

    private List<BluetoothDevice> bondedDevices(BluetoothAdapter adapter) throws SecurityException {
        Set<BluetoothDevice> bonded = adapter.getBondedDevices();
        return bonded != null ? new ArrayList<>(bonded) : new ArrayList<>();
    }

    private static String deviceLabel(BluetoothDevice d) {
        try {
            String name = d.getName();
            return (name == null || name.isEmpty()) ? d.getAddress() : name;
        } catch (SecurityException e) {
            return d.getAddress();
        }
    }

    private static final String PERMISSION_DENIED_MSG =
        "Bluetooth permission denied. Allow 'Nearby devices' for this app in Android Settings > Apps.";

    // ---------------------------------------------------------------------
    // listPairedDevices
    // ---------------------------------------------------------------------

    @PluginMethod
    public void listPairedDevices(PluginCall call) {
        if (!ensurePermission(call, "onListPermission")) return;
        BluetoothAdapter adapter = requireAdapter(call);
        if (adapter == null) return;

        try {
            JSArray arr = new JSArray();
            for (BluetoothDevice d : bondedDevices(adapter)) {
                JSObject o = new JSObject();
                o.put("name", deviceLabel(d));
                o.put("address", d.getAddress());
                arr.put(o);
            }
            JSObject result = new JSObject();
            result.put("devices", arr);
            call.resolve(result);
        } catch (SecurityException e) {
            call.reject(PERMISSION_DENIED_MSG);
        }
    }

    @PermissionCallback
    private void onListPermission(PluginCall call) {
        if (missingConnectPermission()) call.reject(PERMISSION_DENIED_MSG);
        else listPairedDevices(call);
    }

    // ---------------------------------------------------------------------
    // pickPairedDevice: native dialog listing paired Bluetooth devices
    // ---------------------------------------------------------------------

    @PluginMethod
    public void pickPairedDevice(PluginCall call) {
        if (!ensurePermission(call, "onPickPermission")) return;
        BluetoothAdapter adapter = requireAdapter(call);
        if (adapter == null) return;

        final List<BluetoothDevice> devices;
        try {
            devices = bondedDevices(adapter);
        } catch (SecurityException e) {
            call.reject(PERMISSION_DENIED_MSG);
            return;
        }

        if (devices.isEmpty()) {
            call.reject("No paired Bluetooth printers found. Pair your printer in Android Settings > Bluetooth first (PIN is usually 0000 or 1234).");
            return;
        }

        final String[] labels = new String[devices.size()];
        for (int i = 0; i < devices.size(); i++) {
            BluetoothDevice d = devices.get(i);
            labels[i] = deviceLabel(d) + "\n" + d.getAddress();
        }

        getActivity().runOnUiThread(() -> {
            final boolean[] done = { false };
            AlertDialog dialog = new AlertDialog.Builder(getActivity())
                .setTitle("Select Bluetooth Printer")
                .setItems(labels, (d, which) -> {
                    done[0] = true;
                    BluetoothDevice device = devices.get(which);
                    JSObject result = new JSObject();
                    result.put("name", deviceLabel(device));
                    result.put("address", device.getAddress());
                    call.resolve(result);
                })
                .setNegativeButton("Cancel", (d, which) -> {
                    done[0] = true;
                    call.reject("Printer selection cancelled.", "CANCELLED");
                })
                .create();
            dialog.setOnDismissListener(d -> {
                if (!done[0]) {
                    done[0] = true;
                    call.reject("Printer selection cancelled.", "CANCELLED");
                }
            });
            dialog.show();
        });
    }

    @PermissionCallback
    private void onPickPermission(PluginCall call) {
        if (missingConnectPermission()) call.reject(PERMISSION_DENIED_MSG);
        else pickPairedDevice(call);
    }

    // ---------------------------------------------------------------------
    // printRaw: send base64 ESC/POS bytes over Bluetooth SPP
    // ---------------------------------------------------------------------

    @PluginMethod
    public void printRaw(PluginCall call) {
        String address = call.getString("address");
        String data = call.getString("data");
        if (address == null || address.isEmpty() || data == null) {
            call.reject("Printer address and data are required.");
            return;
        }
        if (!ensurePermission(call, "onPrintRawPermission")) return;
        BluetoothAdapter adapter = requireAdapter(call);
        if (adapter == null) return;

        final byte[] bytes;
        try {
            bytes = Base64.decode(data, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid print data.");
            return;
        }

        executor.execute(() -> {
            BluetoothSocket socket = null;
            try {
                try {
                    adapter.cancelDiscovery(); // discovery slows down / breaks RFCOMM connects
                } catch (SecurityException ignored) {
                    // Needs BLUETOOTH_SCAN on Android 12+; safe to skip
                }

                BluetoothDevice device = adapter.getRemoteDevice(address);
                socket = connectSocket(device);

                OutputStream out = socket.getOutputStream();
                for (int i = 0; i < bytes.length; i += WRITE_CHUNK_SIZE) {
                    int len = Math.min(WRITE_CHUNK_SIZE, bytes.length - i);
                    out.write(bytes, i, len);
                    out.flush();
                    Thread.sleep(15); // let low-cost printers keep up with the stream
                }
                out.flush();
                // Give the printer time to drain its buffer before the link is closed,
                // otherwise the tail of the receipt can be lost.
                Thread.sleep(Math.min(3000, 400 + bytes.length / 20));

                JSObject result = new JSObject();
                result.put("bytesWritten", bytes.length);
                call.resolve(result);
            } catch (SecurityException e) {
                call.reject(PERMISSION_DENIED_MSG);
            } catch (IllegalArgumentException e) {
                call.reject("Invalid printer address: " + address);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                call.reject("Printing was interrupted.");
            } catch (IOException e) {
                call.reject("Could not connect to the printer. Make sure it is switched on, in range, and not connected to another phone.", "CONNECT_FAILED");
            } catch (Exception e) {
                call.reject("Bluetooth printing failed: " + e.getMessage());
            } finally {
                if (socket != null) {
                    try { socket.close(); } catch (IOException ignored) { }
                }
            }
        });
    }

    @PermissionCallback
    private void onPrintRawPermission(PluginCall call) {
        if (missingConnectPermission()) call.reject(PERMISSION_DENIED_MSG);
        else printRaw(call);
    }

    /** Tries secure SPP, then insecure SPP, then the reflection channel-1 fallback many cheap printers need. */
    private BluetoothSocket connectSocket(BluetoothDevice device) throws IOException {
        IOException lastError;

        BluetoothSocket socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
        try {
            socket.connect();
            return socket;
        } catch (IOException e) {
            lastError = e;
            try { socket.close(); } catch (IOException ignored) { }
        }

        socket = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
        try {
            socket.connect();
            return socket;
        } catch (IOException e) {
            lastError = e;
            try { socket.close(); } catch (IOException ignored) { }
        }

        try {
            Method m = device.getClass().getMethod("createRfcommSocket", int.class);
            socket = (BluetoothSocket) m.invoke(device, 1);
            if (socket != null) {
                try {
                    socket.connect();
                    return socket;
                } catch (IOException e) {
                    lastError = e;
                    try { socket.close(); } catch (IOException ignored) { }
                }
            }
        } catch (ReflectiveOperationException ignored) {
            // Fallback not available on this device
        }

        throw lastError;
    }

    // ---------------------------------------------------------------------
    // printHtml: Android system print dialog for a self-contained HTML document
    // ---------------------------------------------------------------------

    @PluginMethod
    public void printHtml(PluginCall call) {
        String html = call.getString("html");
        String jobName = call.getString("jobName", "Receipt");
        if (html == null || html.isEmpty()) {
            call.reject("Nothing to print.");
            return;
        }

        getActivity().runOnUiThread(() -> {
            try {
                WebView webView = new WebView(getActivity());
                webView.getSettings().setJavaScriptEnabled(false);
                final boolean[] started = { false };
                webView.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        if (started[0]) return;
                        started[0] = true;
                        try {
                            startSystemPrint(view, jobName);
                            call.resolve();
                        } catch (Exception e) {
                            call.reject("Could not open the Android print dialog: " + e.getMessage());
                        }
                    }
                });
                printWebView = webView;
                webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
            } catch (Exception e) {
                call.reject("Could not prepare the document for printing: " + e.getMessage());
            }
        });
    }

    // ---------------------------------------------------------------------
    // printCurrentPage: replacement for window.print() inside the app WebView
    // ---------------------------------------------------------------------

    @PluginMethod
    public void printCurrentPage(PluginCall call) {
        String jobName = call.getString("jobName", "Sun Bakers Document");
        getActivity().runOnUiThread(() -> {
            try {
                startSystemPrint(getBridge().getWebView(), jobName);
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not open the Android print dialog: " + e.getMessage());
            }
        });
    }

    private void startSystemPrint(WebView webView, String jobName) {
        PrintManager printManager = (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
        if (printManager == null) {
            throw new IllegalStateException("Printing is not available on this device.");
        }
        PrintDocumentAdapter adapter = webView.createPrintDocumentAdapter(jobName);
        PrintAttributes attributes = new PrintAttributes.Builder()
            .setColorMode(PrintAttributes.COLOR_MODE_MONOCHROME)
            .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
            .build();
        printManager.print(jobName, adapter, attributes);
    }
}
