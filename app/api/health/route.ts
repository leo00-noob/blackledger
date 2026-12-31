// Public liveness only. Never touches credentials, the database or providers.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({status: "ok", scope: "liveness"}, {
    headers: {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
  });
}
