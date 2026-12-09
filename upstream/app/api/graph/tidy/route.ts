/** GET /api/graph/tidy — ideas recorded twice; POST {merges:[{keep,drop}]} — merge them. */
import { graphTidyCandidates, graphTidyMerge } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(): Response {
	return graphTidyCandidates();
}

export function POST(request: Request): Promise<Response> {
	return graphTidyMerge(request);
}
