/** GET/PUT /api/sync/preferences — this device's sync preferences (never synced). */
import { syncService, syncFailure as failure, syncJsonBody as jsonBody, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(): Response {
	return ok(syncService().preferences());
}

export async function PUT(request: Request): Promise<Response> {
	try {
		const body = await jsonBody(request);
		return ok(syncService().setPreferences({ wifiOnlyBigFiles: typeof body.wifiOnlyBigFiles === "boolean" ? body.wifiOnlyBigFiles : undefined }));
	} catch (err) {
		return failure(err);
	}
}
