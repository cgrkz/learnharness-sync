/** POST /api/sync/dev — local relay development only (LH_SYNC_DEV_SECRET). */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
	try {
		await syncService().signInDev();
		return ok(syncService().overview());
	} catch (err) {
		return failure(err);
	}
}
