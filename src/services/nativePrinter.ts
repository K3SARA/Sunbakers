/**
 * Native (Android / Capacitor) printing bridge.
 *
 * Android WebView implements neither Web Bluetooth (navigator.bluetooth) nor window.print(),
 * so inside the APK all printing goes through the native ThermalPrinter plugin
 * (android/app/src/main/java/com/sunbakers/repbilling/ThermalPrinterPlugin.java).
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

export interface PairedPrinter {
  name: string;
  address: string;
}

interface ThermalPrinterPlugin {
  listPairedDevices(): Promise<{ devices: PairedPrinter[] }>;
  pickPairedDevice(): Promise<PairedPrinter>;
  printRaw(options: { address: string; data: string }): Promise<{ bytesWritten: number }>;
  printHtml(options: { html: string; jobName?: string }): Promise<void>;
  printCurrentPage(options?: { jobName?: string }): Promise<void>;
}

export const ThermalPrinter = registerPlugin<ThermalPrinterPlugin>('ThermalPrinter');

const SAVED_PRINTER_KEY = 'sb_bluetooth_printer_v1';

export function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export function getSavedPrinter(): PairedPrinter | null {
  try {
    const raw = localStorage.getItem(SAVED_PRINTER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && parsed.address ? parsed : null;
  } catch {
    return null;
  }
}

export function savePrinter(printer: PairedPrinter | null): void {
  try {
    if (printer) localStorage.setItem(SAVED_PRINTER_KEY, JSON.stringify(printer));
    else localStorage.removeItem(SAVED_PRINTER_KEY);
  } catch {
    // ignore storage errors
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

function isCancelled(err: any): boolean {
  return err?.code === 'CANCELLED' || /cancel/i.test(err?.message || '');
}

/**
 * Send ESC/POS bytes to a paired Bluetooth Classic (SPP) thermal printer.
 * Remembers the chosen printer; if it can't be reached, lets the user pick another one once.
 */
export async function printEscPosNative(
  data: Uint8Array,
  onStatusChange?: (status: string) => void
): Promise<{ success: boolean; message: string }> {
  const payload = bytesToBase64(data);

  const pick = async (): Promise<PairedPrinter> => {
    onStatusChange?.('Select your Bluetooth printer...');
    const printer = await ThermalPrinter.pickPairedDevice();
    savePrinter(printer);
    return printer;
  };

  const send = async (printer: PairedPrinter) => {
    onStatusChange?.(`Printing on ${printer.name}...`);
    await ThermalPrinter.printRaw({ address: printer.address, data: payload });
  };

  try {
    let printer = getSavedPrinter();
    const wasSaved = Boolean(printer);
    if (!printer) printer = await pick();

    try {
      await send(printer);
    } catch (err: any) {
      // Saved printer unreachable (switched off / replaced) -> let the user choose again once
      if (!wasSaved || err?.code !== 'CONNECT_FAILED') throw err;
      onStatusChange?.(`Could not reach ${printer.name}.`);
      printer = await pick();
      await send(printer);
    }

    onStatusChange?.('Printed successfully!');
    return { success: true, message: `Printed on ${printer.name}` };
  } catch (err: any) {
    const message = isCancelled(err)
      ? 'Printer selection cancelled.'
      : err?.message || 'Bluetooth printing failed.';
    onStatusChange?.(message);
    return { success: false, message };
  }
}

/** Make window.print() work inside the Android app by routing it to the native print dialog. */
export function installNativeWindowPrint(): void {
  if (!isNativeAndroid()) return;
  window.print = () => {
    ThermalPrinter.printCurrentPage({ jobName: document.title || 'Sun Bakers Document' }).catch((err: any) => {
      alert(err?.message || 'Printing failed.');
    });
  };
}
