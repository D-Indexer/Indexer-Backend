export const CID = {
  parse(value: string) {
    if (value === 'not-a-cid') throw new Error('invalid CID');
    return { toV1: () => ({ toString: () => 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3l2f5cdvm3f4x5fyj4y4x3q4e' }) };
  },
};
