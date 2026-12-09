/** GET /api/sync/devices — every device signed in to your sync. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return ok(await syncService().devices());
	} catch (err) {
		return failure(err);
	}
}
