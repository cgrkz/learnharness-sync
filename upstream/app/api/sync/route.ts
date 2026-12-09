/** GET /api/sync — this device's sync overview (sign-in, lock, status). */
import { syncService, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(): Response {
	const service = syncService();
	service.ensureStarted();
	return ok(service.overview());
}
