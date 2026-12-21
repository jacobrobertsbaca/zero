/** The current build, so pages served from the offline cache can tell whether they're out of date. */
export function GET() {
  return Response.json({ build: process.env.BUILD_ID });
}
