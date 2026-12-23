// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "../BitcoinVerifiers.sol";

/// @dev TEST ONLY. Stand-ins for the two system contracts. They keep a list of
///      Bitcoin headers set by the test and do the real Merkle arithmetic.

contract MockCitreaLightClient is ICitreaLightClient {
    uint256 public blockNumber;
    mapping(uint256 => bytes32) public blockHashes;
    mapping(uint256 => uint256) public depths;

    constructor(uint256 start) {
        blockNumber = start;
    }

    function addBlock(bytes32 blockHash, uint256 depth) external {
        blockHashes[blockNumber] = blockHash;
        depths[blockNumber] = depth;
        blockNumber++;
    }

    function verifyInclusionByTxId(uint256 height, bytes32 txId, bytes calldata header, bytes calldata proof, uint256 index)
        external
        view
        returns (bool)
    {
        if (header.length != 80 || sha256(abi.encodePacked(sha256(header))) != blockHashes[height]) return false;
        if (proof.length != depths[height] * 32) return false;
        bytes32 h = txId;
        for (uint256 i = 0; i < proof.length; i += 32) {
            bytes32 s = bytes32(proof[i:i + 32]);
            h = sha256(abi.encodePacked(sha256(index & 1 == 1 ? abi.encodePacked(s, h) : abi.encodePacked(h, s))));
            index >>= 1;
        }
        return h == bytes32(header[36:68]);
    }
}

contract MockRootstockBridge is IRootstockBridge {
    uint256 public tip;
    mapping(bytes32 => uint256) public heights; // display order
    mapping(bytes32 => bytes32) public roots;   // display order

    function addBlock(bytes32 blockHash, bytes32 root) external {
        tip++;
        heights[blockHash] = tip;
        roots[blockHash] = root;
    }

    /// @dev Drops the latest block from the best chain, as a Bitcoin reorg would.
    function dropBlock(bytes32 blockHash) external {
        require(heights[blockHash] == tip, "not the tip");
        delete heights[blockHash];
        tip--;
    }

    function getBtcTransactionConfirmations(bytes32 txHash, bytes32 blockHash, uint256 path, bytes32[] calldata hashes)
        external
        view
        returns (int256)
    {
        uint256 at = heights[blockHash];
        if (at == 0) return -1;
        if (tip - at > 4320) return -4;
        bytes32 h = _rev(txHash);
        for (uint256 i = 0; i < hashes.length; i++) {
            bytes32 s = _rev(hashes[i]);
            h = sha256(abi.encodePacked(sha256((path >> i) & 1 == 1 ? abi.encodePacked(s, h) : abi.encodePacked(h, s))));
        }
        if (_rev(h) != roots[blockHash]) return -5;
        return int256(tip - at + 1);
    }

    function _rev(bytes32 x) private pure returns (bytes32 r) {
        for (uint256 i = 0; i < 32; i++) r |= bytes32(uint256(uint8(x[i])) << (8 * i));
    }
}
