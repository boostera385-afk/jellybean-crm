import { handleBridgePost } from "@/lib/bridge-api";
import { createFileRoute } from "@tanstack/react-router";

// Called by the Bridge program on a PC, never by a web page: no CORS on purpose.
export const Route = createFileRoute("/api/public/bridge")({
  server: { handlers: { POST: async ({ request }) => handleBridgePost(request) } },
});
