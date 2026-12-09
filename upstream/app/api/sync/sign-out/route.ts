/** POST /api/sync/sign-out — stop syncing on this device; lessons stay here. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
	try {
		await syncService().signOut();
		return ok(syncService().overview());
	} catch (err) {
		return failure(err);
	}
}
