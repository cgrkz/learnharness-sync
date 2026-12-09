/** POST /api/sync/now — sync immediately. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
	try {
		await syncService().syncNow();
		return ok(syncService().overview());
	} catch (err) {
		return failure(err);
	}
}
