import { MY_DATA_PAGE_SIZE, type MyDataPageData } from "@/lib/queries";
import { getMyData, type MyDataListDomain } from "@/server/domain/events";

/** Load page 0 on the server so My Data detail views render immediately without a skeleton flash. */
export async function loadInitialMyDataPage<K extends MyDataListDomain>(
  domain: K,
): Promise<MyDataPageData<K>> {
  const result = await getMyData(domain, { page: 0, size: MY_DATA_PAGE_SIZE });
  return {
    data: result.data.content,
    total: result.data.totalElements,
    page: result.data.number ?? 0,
    last: result.data.last !== false,
    state: result.state,
    fallback: result.fallback,
    degraded: result.degraded,
    reauthenticate: result.reauthenticate,
  };
}
