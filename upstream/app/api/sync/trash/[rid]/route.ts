/** POST /api/sync/trash/:rid — restore a deleted lesson on every device. */
import { syncService, syncFailure as failure, syncOk as ok } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(_request: Request, { params }: { params: Promise<{ rid: string }> }): Promise<Response> {
	try {
		const { rid } = await params;
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(rid)) return Response.json({ error: "Not in the trash." }, { status: 404 });
		return (await syncService().restore(rid)) ? ok({ ok: true }) : Response.json({ error: "Not in the trash any more." }, { status: 404 });
	} catch (err) {
		return failure(err);
	}
}
