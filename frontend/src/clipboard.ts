import { isDesktop } from "./api";
import { Clipboard } from "@wailsio/runtime";

export async function copyText(text: string): Promise<void> {
  if (isDesktop) {
    return Clipboard.SetText(text);
  }

  await navigator.clipboard.writeText(text);
}

export async function readClipboardText(): Promise<string> {
  if (isDesktop) {
    return Clipboard.Text();
  }

  return navigator.clipboard.readText();
}
