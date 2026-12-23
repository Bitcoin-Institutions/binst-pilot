// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "./BINSTProcessV2.sol";

/**
 * @title BINSTProcessV2Factory
 * @notice Deploys BINSTProcessV2 copies, for wallets that cannot send bytecode.
 * @dev Not a registry. Anyone can deploy a copy for any inscription, but only a
 *      copy named by a registration on Bitcoin can ever write.
 */
contract BINSTProcessV2Factory {
    event InstanceCreated(address indexed instance, bytes32 indexed instanceId, string instanceInscriptionId);

    function createInstance(BINSTProcessV2.Config calldata c, BINSTProcessV2.Step[] calldata steps)
        external
        returns (address)
    {
        BINSTProcessV2 p = new BINSTProcessV2(c, steps);
        emit InstanceCreated(address(p), p.instanceId(), c.instanceInscriptionId);
        return address(p);
    }
}
