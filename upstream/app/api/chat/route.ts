import { handleChatRequest, syncService } from "@/src/server";

export async function POST(req: Request) {
	// This fork's sync: a reply to this lesson is running on your other
	// device (its lease), so the lesson is read-only here until it finishes;
	// answering now would split it into two copies. The client shows a 409
	// as "A turn is already running — try again in a moment."
	const body = (await req.clone().json().catch(() => null)) as { chatId?: unknown } | null;
	if (typeof body?.chatId === "string" && syncService().isBusyElsewhere(body.chatId)) {
		return Response.json({ error: "A reply to this lesson is running on your other device." }, { status: 409 });
	}
	return handleChatRequest(req);
}
