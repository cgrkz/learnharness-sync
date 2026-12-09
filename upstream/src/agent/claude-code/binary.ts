import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

type SearchSpec = {
	paths: path.PlatformPath;
	names: string[];
	knownDirs: string[];
};

function getWindowsSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.win32;
	const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
	const npmPrefix = env.npm_config_prefix ?? paths.join(appData, "npm");

	return {
		paths,
		// Direct spawn deliberately uses no shell. A .cmd-only npm install
		// is not runnable and must not count as an available provider.
		names: ["claude.exe"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".claude", "local"),
			npmPrefix,
			// `npm install -g @anthropic-ai/claude-code` puts only claude.cmd /
			// claude.ps1 shims in the prefix; the native claude.exe they launch
			// lives inside the package.
			paths.join(npmPrefix, "node_modules", "@anthropic-ai", "claude-code", "bin"),
		],
	};
}

function getPosixSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.posix;
	const npmBin = env.npm_config_prefix
		? paths.join(env.npm_config_prefix, "bin")
		: paths.join(homeDir, ".npm-global", "bin");

	return {
		paths,
		names: ["claude"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".claude", "local"),
			npmBin,
			"/opt/homebrew/bin",
			"/usr/local/bin",
			// Nix (home-manager with useUserPackages, standalone home-manager /
			// nix profile, NixOS/nix-darwin system packages). These are only on
			// PATH after shell init, so desktop launches never see them.
			...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
			paths.join(homeDir, ".nix-profile", "bin"),
			"/run/current-system/sw/bin",
		],
	};
}

export function resolveClaudeBinary({ env, platform, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): string | null {
	const { paths, names, knownDirs } = platform === "win32"
		? getWindowsSearchSpec(env, homeDir)
		: getPosixSearchSpec(env, homeDir);

	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);

	for (const name of names) {
		for (const dir of [...pathDirs, ...knownDirs]) {
			// Discovery is relative to the server cwd; probes/model work use
			// different directories and must receive the same absolute identity.
			const candidate = paths.resolve(cwd, dir, name);
			if (isExecutable(candidate)) return candidate;
		}
	}

	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/** Android: the shell installs Claude Code's official Linux build into the
 * app's home (android/ClaudeCode.kt). Android won't exec a downloaded file,
 * so it runs through the musl loader the APK ships (LH_ANDROID_ELF_LOADER). */
function androidClaudeBinary(env: Record<string, string | undefined>): string | null {
	const binary = env.LH_ANDROID_CLAUDE_BIN;
	if (!binary || !env.LH_ANDROID_ELF_LOADER) return null;
	try {
		return fs.statSync(binary).isFile() ? binary : null;
	} catch {
		return null;
	}
}

/** The process to start for `claude <args>`: the binary itself, or on
 * Android the loader with the binary as its first argument. */
export function claudeCommand(binary: string, args: string[], env: Record<string, string | undefined> = process.env): [string, string[]] {
	const loader = env.LH_ANDROID === "1" ? env.LH_ANDROID_ELF_LOADER : undefined;
	return loader ? [loader, [binary, ...args]] : [binary, args];
}

/** Android: Claude Code reaches the internet through the shell's local
 * HTTPS proxy (musl can't resolve names without /etc/resolv.conf). */
export function claudeProcessEnv<T extends Record<string, string | undefined>>(env: T): T {
	if (process.env.LH_ANDROID !== "1") return env;
	const result: Record<string, string | undefined> = { ...env, DISABLE_AUTOUPDATER: "1", TERM: "dumb", NO_COLOR: "1" };
	const proxy = process.env.LH_ANDROID_CLAUDE_PROXY;
	if (proxy) Object.assign(result, { HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" });
	for (const name of ["LH_ANDROID_RENDER_SECRET", "LH_ANDROID_RENDER_URL", "LH_ANDROID_CLAUDE_PROXY", "LD_LIBRARY_PATH"]) delete result[name];
	return result as T;
}

export function getClaudeBinary(): string | null {
	if (process.env.LH_ANDROID === "1") return androidClaudeBinary(process.env);
	return resolveClaudeBinary({
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
		isExecutable: isExecutableFile,
	});
}
