// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

/**
 * @title Bip340
 * @notice BIP-340 (Schnorr) signature check in plain Solidity, so the same code
 *         runs on Citrea, Rootstock and any other EVM chain.
 *
 * @dev Uses the known `ecrecover` trick: it recovers the address of s*G - e*P,
 *      which must be the address of R. `ecrecover` returns only an address, so
 *      the caller passes the even y coordinate of R as a hint (`ry`). A wrong
 *      hint can only make a valid signature fail, never make a bad one pass.
 *      Not audited.
 */
library Bip340 {
    struct Sig {
        uint256 rx; // first 32 bytes of the signature
        uint256 s;  // last 32 bytes of the signature
        uint256 ry; // even y coordinate of R (hint)
    }

    uint256 private constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    uint256 private constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    /// @dev sha256("BIP0340/challenge")
    bytes32 private constant TAG = 0x7bb52d7a9fef58323eb1bf7a407db382d2f3f2d81bb1224f49fe518f6d48d37c;

    /**
     * @param px  x-only public key
     * @param m   32-byte message
     * @dev A key with px >= N (about 1 in 2^128) is refused, because `ecrecover`
     *      cannot take it as `r`.
     */
    function verify(bytes32 px, bytes32 m, Sig memory sig) internal pure returns (bool) {
        uint256 x = uint256(px);
        if (x == 0 || x >= N) return false;
        if (sig.rx >= P || sig.ry >= P || sig.ry & 1 == 1 || sig.s >= N) return false;
        // R must be on the curve: y^2 = x^3 + 7
        if (mulmod(sig.ry, sig.ry, P) != addmod(mulmod(sig.rx, mulmod(sig.rx, sig.rx, P), P), 7, P)) return false;

        uint256 e = uint256(sha256(abi.encodePacked(TAG, TAG, sig.rx, px, m))) % N;
        if (e == 0) return false;

        address r = ecrecover(
            bytes32(N - mulmod(sig.s, x, N)),
            27,
            px,
            bytes32(N - mulmod(e, x, N))
        );
        return r != address(0) && r == address(uint160(uint256(keccak256(abi.encodePacked(sig.rx, sig.ry)))));
    }
}
