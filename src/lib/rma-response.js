function rmaStaffResponse(row, principal) {
  if (!row) return row;
  const { rma_token, rma_token_hash, bank_info, ...response } = row;
  if (principal?.isOwner || principal?.permissions?.includes('payments.write')) {
    if (Object.hasOwn(row, 'bank_info')) response.bank_info = bank_info;
  }
  return response;
}

module.exports = { rmaStaffResponse };
