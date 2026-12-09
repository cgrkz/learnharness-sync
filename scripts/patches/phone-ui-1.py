"""Phone UI round 1: settings dialog full-screen with a top tab strip; Back closes the drawer."""
import pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parents[2] / "upstream"


def patch(rel, pairs):
    p = ROOT / rel
    s = p.read_text()
    for old, new in pairs:
        if new in s and old not in s:
            continue  # already applied
        if s.count(old) != 1:
            sys.exit(f"{rel}: expected one match for {old[:70]!r}, found {s.count(old)}")
        s = s.replace(old, new)
    p.write_text(s)
    print("patched", rel)


patch("components/settings/settings-dialog.tsx", [
    (
        'className="settings-dialog-pop flex h-[620px] max-h-[85vh] w-[920px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"',
        'className="settings-dialog-pop flex h-[620px] max-h-[85vh] w-[920px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl max-md:h-full max-md:max-h-full max-md:w-full max-md:max-w-full max-md:rounded-none max-md:border-0"',
    ),
    (
        '<div className="flex min-h-0 flex-1">\n\t\t\t\t{/* Left nav',
        '<div className="flex min-h-0 flex-1 max-md:flex-col">\n\t\t\t\t{/* Left nav',
    ),
    (
        'className="flex min-h-0 w-48 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-2"',
        'className="flex min-h-0 w-48 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-2 max-md:w-full max-md:flex-row max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-r-0 max-md:border-b"',
    ),
    (
        '{index === SECTIONS.length && <hr className="my-2 border-border" />}',
        '{index === SECTIONS.length && <hr className="my-2 border-border max-md:hidden" />}',
    ),
    (
        'className={`flex w-full items-center gap-2 break-words rounded-sm px-3 py-1.5 text-left font-ui text-sm transition-colors ${',
        'className={`flex w-full items-center gap-2 break-words rounded-sm px-3 py-1.5 text-left font-ui text-sm transition-colors max-md:w-auto max-md:whitespace-nowrap ${',
    ),
    (
        '{s.id === "plugins" && <hr className="my-2 border-border" />}',
        '{s.id === "plugins" && <hr className="my-2 border-border max-md:hidden" />}',
    ),
])

patch("components/sidebar.tsx", [
    (
        '''	const close = useCallback(() => setOpen(false), []);
''',
        '''	const close = useCallback(() => setOpen(false), []);

	// Android system Back closes an open drawer first (lh-android.js asks).
	useEffect(() => {
		if (!phone || !open) return;
		const onBack = (event: Event) => {
			event.preventDefault();
			setOpen(false);
		};
		window.addEventListener("lh:android-back", onBack);
		return () => window.removeEventListener("lh:android-back", onBack);
	}, [phone, open]);
''',
    ),
])
