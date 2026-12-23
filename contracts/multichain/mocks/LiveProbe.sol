// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import {BINSTProcessV2} from "../BINSTProcessV2.sol";
import {RootstockBitcoinVerifier} from "../BitcoinVerifiers.sol";

/**
 * @notice TEST ONLY. Runs the real contracts against Rootstock's live bridge
 *         inside one read-only `eth_call`. The call sends this contract's
 *         creation code, and the constructor returns the results instead of code.
 *         Nothing is deployed and no key is used.
 *
 * @dev Any confirmed Bitcoin transaction will do: the output it spends plays the
 *      seal. Used by scripts/check-rootstock-bridge.mjs.
 *
 *      Returns abi.encode(flags, gas of isConfirmed, gas of followSeal, gas to deploy
 *      the instance contract). Flags:
 *        1  the verifier accepts the transaction
 *        2  the verifier accepts a false transaction
 *        4  the instance followed the transaction and points at its output 0
 *        8  the instance followed the same transaction twice
 */
contract LiveProbe {
    constructor(
        address bridge,
        uint256 confirmations,
        bytes32 sealTxid,
        uint32 sealVout,
        bytes memory rawTx,
        bytes memory proof
    ) {
        uint256 flags;
        RootstockBitcoinVerifier v = new RootstockBitcoinVerifier(bridge, confirmations);
        bytes32 txid = sha256(abi.encodePacked(sha256(rawTx)));

        uint256 g = gasleft();
        if (v.isConfirmed(txid, proof)) flags |= 1;
        uint256 gasConfirm = g - gasleft();
        if (v.isConfirmed(sha256("false"), proof)) flags |= 2;

        BINSTProcessV2.Step[] memory steps = new BINSTProcessV2.Step[](1);
        steps[0] = BINSTProcessV2.Step("Probe", "approval", 0);
        g = gasleft();
        BINSTProcessV2 p = new BINSTProcessV2(
            BINSTProcessV2.Config("probe", "probe", sealTxid, sealVout, "admin", "l2", "btc", address(v), 0, 0), steps
        );
        uint256 gasDeploy = g - gasleft();

        g = gasleft();
        try p.followSeal(rawTx, proof) {
            if (p.sealTxid() == txid && p.sealVout() == 0 && !p.active()) flags |= 4;
        } catch {}
        uint256 gasFollow = g - gasleft();
        try p.followSeal(rawTx, proof) { flags |= 8; } catch {}

        bytes memory out = abi.encode(flags, gasConfirm, gasFollow, gasDeploy);
        assembly { return(add(out, 32), mload(out)) }
    }
}
