function isAddressedWorkloadExempt(agentId) {
  return Number.isSafeInteger(agentId) && agentId > 0
    && String(process.env.ADDRESSED_WORKLOAD_EXEMPT_AGENT_IDS || '')
      .split(',').some(value => Number(value.trim()) === agentId);
}

module.exports = { isAddressedWorkloadExempt };
