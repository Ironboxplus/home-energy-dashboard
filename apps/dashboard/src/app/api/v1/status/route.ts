import { GET as dashboardGet } from "@/app/api/v1/dashboard/route";
export const runtime = "nodejs";
export async function GET(request: Request) { return dashboardGet(request); }
