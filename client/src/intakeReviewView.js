export const INTAKE_STATES = [
  ['pending', 'Needs review'], ['suppressed', 'Automatically excluded'],
  ['dismissed', 'Marked non-support'], ['approved', 'Released to tickets'], ['processing', 'Being released'],
];
export function intakeItemView(row) {
  return {
    title: row.subject || '(No subject)',
    reason: (row.reasonCode || 'unclear_intent').replace(/_/g, ' '),
    when: new Date(row.createdAt).toLocaleString(),
    canApprove: ['pending', 'suppressed', 'dismissed', 'processing'].includes(row.state),
    canDismiss: ['pending', 'suppressed'].includes(row.state),
    ticketLink: row.ticketId ? `#/tickets/${row.ticketId}` : null,
  };
}
