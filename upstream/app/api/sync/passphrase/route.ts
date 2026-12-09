/** POST /api/sync/passphrase {passphrase} — set (first device) or enter it.
 *  PUT {current, next} — change it on every device. */
import { syncService, syncFailure as failure, syncJsonBody as jsonBody, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET — whether a passphrase exists yet (the first device sets it). */
export async function GET(): Promise<Response> {
	try {
		return ok({ exists: await syncService().keyringExists() });
	} catch (err) {
		return failure(err);
	}
}

export async function POST(request: Request): Promise<Response> {
	try {
		const { passphrase } = await jsonBody(request);
		return ok(await syncService().enterPassphrase(String(passphrase ?? "")));
	} catch (err) {
		return failure(err);
	}
}

export async function PUT(request: Request): Promise<Response> {
	try {
		const { current, next } = await jsonBody(request);
		await syncService().changePassphrase(String(current ?? ""), String(next ?? ""));
		return ok({ ok: true });
	} catch (err) {
		return failure(err);
	}
}
