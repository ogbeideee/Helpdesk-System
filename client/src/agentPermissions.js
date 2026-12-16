export function hasPermission(agent, key) {
  return agent?.role === 'admin' || (agent?.role === 'agent' && agent.permissions?.includes(key) === true);
}
