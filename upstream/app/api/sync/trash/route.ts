/** GET /api/sync/trash — lessons deleted in the last 30 days (any device). */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(): Response {
	try {
		return ok({ trash: syncService().trash() });
	} catch (err) {
		return failure(err);
	}
}
