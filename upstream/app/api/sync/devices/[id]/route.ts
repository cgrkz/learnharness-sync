/** DELETE /api/sync/devices/:id — remove a device (a lost phone) from sync. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	try {
		const { id } = await params;
		if (!/^dev_[a-f0-9]{12}$/.test(id)) return Response.json({ error: "No such device." }, { status: 404 });
		await syncService().removeDevice(id);
		return ok({ ok: true });
	} catch (err) {
		return failure(err);
	}
}
