// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

/**
 * @notice Answers one question on any L2: is this transaction buried deep enough
 *         in Bitcoin? Each chain has its own way to know, so each has an adapter.
 *         An adapter must return false or revert when it is not sure.
 */
interface IBitcoinVerifier {
    /// @param txid   internal byte order (raw double SHA-256)
    /// @param proof  adapter-specific, see each adapter
    function isConfirmed(bytes32 txid, bytes calldata proof) external view returns (bool);
}

// ── Citrea ───────────────────────────────────────────────────────

interface ICitreaLightClient {
    function blockNumber() external view returns (uint256);
    function verifyInclusionByTxId(
        uint256 height,
        bytes32 txId,
        bytes calldata blockHeader,
        bytes calldata proof,
        uint256 index
    ) external view returns (bool);
}

/**
 * @title CitreaBitcoinVerifier
 * @notice Uses Citrea's Bitcoin Light Client system contract,
 *         0x3100000000000000000000000000000000000001 on mainnet and testnet.
 *
 * @dev Citrea adds a Bitcoin block only once it is final for Citrea, so
 *      `extraDepth` counts blocks on top of that wait. 0 is a normal value.
 *      proof = abi.encode(uint256 height, bytes header, bytes siblings, uint256 index)
 */
contract CitreaBitcoinVerifier is IBitcoinVerifier {
    ICitreaLightClient public immutable lightClient;
    uint256 public immutable extraDepth;

    constructor(address _lightClient, uint256 _extraDepth) {
        require(_lightClient != address(0), "Zero light client");
        lightClient = ICitreaLightClient(_lightClient);
        extraDepth = _extraDepth;
    }

    function isConfirmed(bytes32 txid, bytes calldata proof) external view returns (bool) {
        (uint256 height, bytes memory header, bytes memory siblings, uint256 index) =
            abi.decode(proof, (uint256, bytes, bytes, uint256));
        if (txid == 0) return false;
        // blockNumber is the NEXT height to be added
        uint256 next = lightClient.blockNumber();
        if (height >= next || next - 1 - height < extraDepth) return false;
        return lightClient.verifyInclusionByTxId(height, txid, header, siblings, index);
    }
}

// ── Rootstock ────────────────────────────────────────────────────

interface IRootstockBridge {
    function getBtcTransactionConfirmations(
        bytes32 txHash,
        bytes32 blockHash,
        uint256 merkleBranchPath,
        bytes32[] calldata merkleBranchHashes
    ) external view returns (int256);
}

/**
 * @title RootstockBitcoinVerifier
 * @notice Uses Rootstock's bridge precompile (RSKIP-122),
 *         0x0000000000000000000000000000000001000006.
 *
 * @dev The bridge returns a confirmation count, or a negative number on failure.
 *      It refuses blocks more than 4,320 deep, so a hand-over must be proven
 *      within about 30 days.
 *
 *      Hashes for the bridge are in display order (reversed), so this adapter
 *      reverses the txid. That order comes from reading rskj, not from a live
 *      call: confirm it on Rootstock testnet before use. A wrong order fails
 *      closed.
 *      proof = abi.encode(bytes32 blockHash, uint256 path, bytes32[] siblings)
 */
contract RootstockBitcoinVerifier is IBitcoinVerifier {
    IRootstockBridge public immutable bridge;
    uint256 public immutable minConfirmations;

    constructor(address _bridge, uint256 _minConfirmations) {
        require(_bridge != address(0), "Zero bridge");
        require(_minConfirmations > 0 && _minConfirmations <= 4320, "Bad confirmations");
        bridge = IRootstockBridge(_bridge);
        minConfirmations = _minConfirmations;
    }

    function isConfirmed(bytes32 txid, bytes calldata proof) external view returns (bool) {
        (bytes32 blockHash, uint256 path, bytes32[] memory siblings) =
            abi.decode(proof, (bytes32, uint256, bytes32[]));
        int256 n = bridge.getBtcTransactionConfirmations(_reverse(txid), blockHash, path, siblings);
        return n > 0 && uint256(n) >= minConfirmations;
    }

    function _reverse(bytes32 x) private pure returns (bytes32 r) {
        for (uint256 i = 0; i < 32; i++) r |= bytes32(uint256(uint8(x[i])) << (8 * i));
    }
}
