// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

/**
 * @title BitcoinTx
 * @notice Reads a raw Bitcoin transaction for two facts: does it spend a given
 *         output, and which BINST registration does it commit to.
 *
 * @dev Input is the transaction WITHOUT witness data (the form whose double
 *      SHA-256 is the txid). The parser is strict: every byte must be used, and
 *      anything unusual reverts. Transactions of 64 bytes or less are refused,
 *      because an inner Merkle node is 64 bytes and could be passed off as one.
 *
 *      Txids are in internal byte order (the raw hash), not the reversed order
 *      that explorers show.
 */
library BitcoinTx {
    /// @dev OP_RETURN, push 36 bytes, "BNS1", then the 32-byte registration digest.
    bytes6 internal constant COMMIT_PREFIX = 0x6a24424e5331;

    function txid(bytes memory raw) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(raw)));
    }

    /**
     * @param raw       transaction without witness
     * @param prevTxid  txid of the output that must be spent
     * @param prevVout  index of that output
     * @return spends      true if one input spends prevTxid:prevVout
     * @return commitment  the BINST registration digest, or 0 if there is none
     */
    function inspect(bytes memory raw, bytes32 prevTxid, uint32 prevVout)
        internal
        pure
        returns (bool spends, bytes32 commitment)
    {
        require(raw.length > 64, "tx too short");
        uint256 o = 4; // version
        uint256 n;

        (n, o) = _varint(raw, o);
        require(n > 0, "no inputs or witness form");
        for (uint256 i = 0; i < n; i++) {
            bytes32 h = _bytes32(raw, o);
            uint32 v = uint32(_le(raw, o + 32, 4));
            if (h == prevTxid && v == prevVout) spends = true;
            uint256 len;
            (len, o) = _varint(raw, o + 36);
            o = _skip(raw, o, len + 4); // script and sequence
        }

        (n, o) = _varint(raw, o);
        require(n > 0, "no outputs");
        for (uint256 i = 0; i < n; i++) {
            uint256 len;
            (len, o) = _varint(raw, _skip(raw, o, 8)); // value
            uint256 end = _skip(raw, o, len);
            if (len == 38 && bytes6(_bytes32(raw, o)) == COMMIT_PREFIX) {
                require(commitment == 0, "two registrations");
                commitment = _bytes32(raw, o + 6);
                require(commitment != 0, "empty registration");
            }
            o = end;
        }
        require(o + 4 == raw.length, "trailing bytes"); // locktime
    }

    function _skip(bytes memory raw, uint256 o, uint256 len) private pure returns (uint256 end) {
        end = o + len;
        require(end <= raw.length, "tx truncated");
    }

    function _bytes32(bytes memory raw, uint256 o) private pure returns (bytes32 r) {
        require(o + 32 <= raw.length, "tx truncated");
        assembly {
            r := mload(add(add(raw, 32), o))
        }
    }

    function _le(bytes memory raw, uint256 o, uint256 len) private pure returns (uint256 r) {
        require(o + len <= raw.length, "tx truncated");
        for (uint256 i = 0; i < len; i++) r |= uint256(uint8(raw[o + i])) << (8 * i);
    }

    function _varint(bytes memory raw, uint256 o) private pure returns (uint256 v, uint256 next) {
        uint256 first = _le(raw, o, 1);
        if (first < 0xfd) return (first, o + 1);
        uint256 len = first == 0xfd ? 2 : first == 0xfe ? 4 : 8;
        v = _le(raw, o + 1, len);
        require(v >= (len == 2 ? 0xfd : len == 4 ? 0x10000 : 0x100000000), "varint not minimal");
        next = o + 1 + len;
    }
}
