/** 轻量 GET 端点处理，从 handleLlm 拆出以控制主入口圈复杂度。 */

function modelsPayload() {
  return { object: 'list', data: [
    { id: 'roost-test-model', name: 'Roost Mock Test Model (本地模拟·非官方)', object: 'model',
      created: Math.floor(Date.now() / 1000), owned_by: 'roost-mock-live (local simulation, not official)' },
  ] };
}

export function handleLlmGet(req, pathname, ctx) {
  const { res, active, writeJson } = ctx;
  if (req.method !== 'GET') return false;
  if (pathname === '/ping' || pathname === '/status') {
    writeJson(res, 200, { ok: true, service: 'roost-mock-live', config: active });
    return true;
  }
  if (pathname === '/v1/models') {
    writeJson(res, 200, modelsPayload());
    return true;
  }
  return false;
}
