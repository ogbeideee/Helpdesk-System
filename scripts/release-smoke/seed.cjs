const bcrypt = require('bcryptjs');
const prisma = require(process.cwd() + '/server/src/lib/prisma');

async function seed() {
  if (!process.env.SMOKE_PASSWORD || new URL(process.env.DATABASE_URL).pathname !== '/release_smoke') {
    throw new Error('Release smoke fixtures require a disposable release_smoke database');
  }
  const passwordHash = await bcrypt.hash(process.env.SMOKE_PASSWORD, 10);
  await prisma.$transaction(async (tx) => {
    const agent = await tx.agent.create({
      data: { name: 'Smoke Agent', email: 'agent@example.com', role: 'agent', passwordHash },
    });
    await tx.agent.create({
      data: { name: 'Smoke Admin', email: 'admin@example.com', role: 'admin', passwordHash },
    });
    await tx.ticket.create({
      data: {
        ticketNumber: 'INC-999001',
        shortDescription: 'Release smoke test ticket',
        requesterEmail: 'requester@example.com',
        assignedAgentId: agent.id,
        state: 'IN_PROGRESS',
      },
    });
  });
}

seed().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
