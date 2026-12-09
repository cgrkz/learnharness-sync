/**
 * Files that live on your other device (this fork's sync, sync/DESIGN.md
 * "Attachments"). Learner file tools ask here before opening a path: with
 * sync off — or for a path that exists on this device — the path comes back
 * unchanged; for a file the tutor opened on another device, sync downloads
 * it and answers with the local copy. The sync service registers the
 * resolver; the tools never import sync.
 */

type Resolver = (raw: string) => Promise<string>;

interface RemoteFilesGlobal {
	__lhRemoteFileResolver?: Resolver | null;
}

const slot = () => globalThis as typeof globalThis & RemoteFilesGlobal;

export function setRemoteFileResolver(resolver: Resolver | null): void {
	slot().__lhRemoteFileResolver = resolver;
}

export async function localFilePath(raw: string): Promise<string> {
	const resolver = slot().__lhRemoteFileResolver;
	return resolver ? resolver(raw) : raw;
}

/**
 * The path a file tool opens for `raw`: this device's own files go through
 * the usual checks (`check`: protected locations, File access folders); a
 * copy synced from the other device is opened as is. It sits in sync's
 * download folder, outside any allowed folders here, and the tutor already
 * opened it on the device that has it.
 */
export async function openableFilePath(raw: string, check: (p: string) => string): Promise<string> {
	const local = await localFilePath(raw);
	return local === raw ? check(raw) : local;
}
