/**
 * This device's sync sign-in: the relay URL, the device token the relay
 * issued, and — once the passphrase has been entered — the data key.
 * Kept beside the API-key file (same directory, mode 0600), never inside
 * the data directory, so it can't be synced or copied with lessons.
 */
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export interface SyncCredentials {
	relayUrl: string;
	deviceId: string;
	token: string;
	email: string;
	deviceName: string;
	/** base64 data key; absent until the passphrase is entered on this device. */
	dataKey?: string;
}

export function credentialsFile(authFile: string): string {
	return path.join(path.dirname(authFile), "sync-credentials.json");
}

export function readCredentials(file: string): SyncCredentials | null {
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as SyncCredentials;
		if (typeof raw.relayUrl !== "string" || typeof raw.token !== "string" || typeof raw.deviceId !== "string") return null;
		return raw;
	} catch {
		return null;
	}
}

export function writeCredentials(file: string, credentials: SyncCredentials): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(credentials, null, "\t"), { mode: 0o600 });
}

export function clearCredentials(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch {
		// Not signed in.
	}
}
