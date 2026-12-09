"use client";
/**
 * Settings → Graph → Tidy graph (src/core/graph-tidy.ts): finds ideas
 * recorded twice (typically learned on two devices before they synced) and
 * merges the pairs you choose. Nothing happens until you press the button.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { BrailleSpinner } from "@/components/braille-spinner";
import { SettingsGroup, SettingsRow } from "./controls.tsx";

interface Pair {
	keep: { id: string; name: string; statement: string };
	drop: { id: string; name: string; statement: string };
	reason: string;
}

export function GraphTidy() {
	const [pairs, setPairs] = useState<Pair[] | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const look = async () => {
		setBusy(true);
		setMessage(null);
		try {
			const res = await fetch("/api/graph/tidy");
			const body = (await res.json()) as { pairs?: Pair[] };
			setPairs(body.pairs ?? []);
		} catch {
			setMessage("Couldn't read the graph.");
		} finally {
			setBusy(false);
		}
	};
	const merge = async (chosen: Pair[]) => {
		setBusy(true);
		setMessage(null);
		try {
			const res = await fetch("/api/graph/tidy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ merges: chosen.map((p) => ({ keep: p.keep.id, drop: p.drop.id })) }) });
			const body = (await res.json()) as { merged?: number; error?: string };
			setMessage(res.ok ? `Merged ${body.merged} duplicate${body.merged === 1 ? "" : "s"}.` : body.error ?? "Couldn't merge.");
		} finally {
			setBusy(false);
			await look();
		}
	};
	return (
		<SettingsGroup label="Tidy graph" testid="graph-tidy">
			<SettingsRow label="Find duplicate ideas" hint="The same idea can end up in the graph twice when two devices learn it before they sync. You choose what merges.">
				<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void look()} data-testid="graph-tidy-find">
					{busy && <BrailleSpinner label="Looking" />}Tidy graph
				</Button>
			</SettingsRow>
			{pairs && pairs.length === 0 && <p role="status" className="text-xs text-muted-foreground">No duplicates found.</p>}
			{pairs && pairs.length > 0 && (
				<>
					{pairs.map((p) => (
						<SettingsRow key={p.drop.id} label={`${p.drop.name} → ${p.keep.name}`} hint={`${p.reason}: “${p.drop.statement}” joins “${p.keep.statement}”`}>
							<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => void merge([p])}>Merge</Button>
						</SettingsRow>
					))}
					{pairs.length > 1 && (
						<div>
							<Button type="button" size="xs" className="cursor-pointer" disabled={busy} onClick={() => void merge(pairs)} data-testid="graph-tidy-merge-all">Merge all {pairs.length}</Button>
						</div>
					)}
				</>
			)}
			{message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
		</SettingsGroup>
	);
}
