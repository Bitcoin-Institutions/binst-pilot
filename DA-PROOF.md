# Worked Example: the Commitment to an Instance on Bitcoin

This document traces the transactions of one process instance on Citrea testnet to the commitment that covers them on Bitcoin testnet4. It is a dated record from March 2026. It concerns a `ProcessInstance`, a contract that has since been superseded by `BINSTProcess`. The procedure for locating a commitment is the same.

## What is shown, and what is not

**Shown.** The L2 blocks that contain the five transactions of the instance lie in the range covered by one sequencer commitment, which is confirmed on Bitcoin.

**Not shown.**

- That the state transitions were valid. A commitment fixes which blocks were produced. Validity is the subject of batch proofs, which were located and not verified.
- That the blocks belong to the commitment's Merkle tree. The range was compared. The tree was not recomputed.
- That the instance was authorised by an institution. The contract does not record this.
- That the state can be recovered from the commitment. It is a hash. State differences are contained in the batch proofs.

The file name is retained so that existing links continue to work. The word *proof* in it refers to the location of the commitment.

## 1. L2 transactions

Instance `0x2066B17e0e6bD9AB1bbC76A146f68eBfca7C6f4f`, created by `0x8CF6fe5cd0905b6bFb81643b0DCda64Af32fd762` from template contract `0x3A6A07C5D2C420331f68DD407AaFff92f3275a86`.

| Action | L2 block | Transaction (prefix) |
|---|---|---|
| Deployment | 23,971,461 | `0x74335…` |
| Step 1 | 23,971,463 | `0x00b0e…` |
| Step 2 | 23,971,466 | `0x3317f…` |
| Step 3 | 23,971,469 | `0xda86a…` |
| Step 4, completing the instance | 23,971,472 | `0x57c8e…` |

## 2. State of the contract

| Slot | Field | Value |
|---|---|---|
| 0 | `template` | `0x3a6a07c5d2c420331f68dd407aafff92f3275a86` |
| 1 | `creator` | `0x8cf6fe5cd0905b6bfb81643b0dcda64af32fd762` |
| 2 | `currentStepIndex` | 4 |
| 3 | `totalSteps` | 4 |
| 4 | `completed` | true |
| 5 | `createdAt` | 1774750572 |

## 3. Sequencer commitment

| Field | Value |
|---|---|
| Bitcoin block (testnet4) | 127,747 |
| Bitcoin transaction | `ce8a015b670a47ade22cacba193cfbf5fba535752fb3c2c738bd2f7bcfc468c2` |
| Index | 16,697 |
| Last L2 block | 23,972,028 |
| First L2 block, derived from the previous commitment | 23,971,029 |
| Public key in the script | `015a7c4d2cc1c771198686e2ebef6fe7004f4136d61f6225b061d1bb9b821b9b` |

The range contains the five blocks of section 1.

## 4. Batch proofs in the same Bitcoin block

Four transactions carrying complete batch proofs were found, with IDs beginning `f03860a10f24dd28ecaf`, `060bde94f70bfb78af00`, `efb3cfaa2c169acbc78c` and `fb8d35f3c372a377c390`. They were not verified, and the range covered by each was not established. Citrea's software permits mock proofs on test networks. Proofs published since November 2026 use another format, which `citrea-decoder` does not support.

## 5. Reproduction

```bash
# The Bitcoin transaction
bitcoin-cli -testnet4 getrawtransaction \
  ce8a015b670a47ade22cacba193cfbf5fba535752fb3c2c738bd2f7bcfc468c2 1

# The commitment in it (tool from BINST-protocol)
binst scan --block 127747 --kind 4 --format json
#   expected: l2_end_block_number = 23972028

# The L2 block of the deployment
curl -s https://explorer.testnet.citrea.xyz/api/v2/transactions/0x7433558c901e634aeb137865953ba2462265df6bf8a5b3e2fe521dee97624410
#   expected: block number 23971461

# The field "completed"
cast storage 0x2066B17e0e6bD9AB1bbC76A146f68eBfca7C6f4f 4 \
  --rpc-url https://rpc.testnet.citrea.xyz
```

A complete check would also obtain the L2 blocks of the range from a Citrea node, compute their Merkle root and compare it with the commitment, and verify the signature on the payload.

## 6. Consequence for the design

Because all L2 blocks are committed to Bitcoin, an instance need not be inscribed to fix the order of its steps. This is the reason that BINST inscribes institutions and definitions only. The two methods are not equivalent. An inscription contains the record and can be read from Bitcoin alone. A commitment allows a record obtained elsewhere to be checked, and the record itself must come from an L2 node. The latest state can in principle also be taken from the state differences in the proofs, which do not include events.
