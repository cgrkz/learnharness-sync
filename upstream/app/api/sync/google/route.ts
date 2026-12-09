/** POST /api/sync/google — start Sign in with Google; returns the page to open in the browser. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
	try {
		return ok(await syncService().startGoogle());
	} catch (err) {
		return failure(err);
	}
}
