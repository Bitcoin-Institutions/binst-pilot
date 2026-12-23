// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "./Bip340.sol";
import "./BitcoinTx.sol";
import "./BitcoinVerifiers.sol";

/**
 * @title BINSTProcessV2
 * @notice One process instance that can run on several L2s, one at a time.
 *
 * @dev Deploy one copy per chain, all for the same instance inscription. Bitcoin
 *      says which copy may write:
 *
 *        - The "seal" is the Bitcoin output that holds the instance inscription.
 *          It starts at the inscription's own output. Each time it is spent, the
 *          new seal is output 0 of the spending transaction.
 *        - A registration is a spend of the seal that also commits, in an
 *          OP_RETURN, to a record naming the next chain and contract. Bitcoin
 *          lets an output be spent once, so there is one registration per turn.
 *        - `followSeal` proves a spend to this contract and always stops it
 *          from writing. `activate` then starts it, if the record names it.
 *
 *      Every step is signed with BIP-340 by the key the step names (or by the
 *      admin key). The signature covers the chain, contract, turn, position and
 *      previous head, so it cannot be used on another chain, in another turn or
 *      twice. Who sends the transaction does not matter.
 *
 *      A copy that is not writing is a read-only mirror: `syncHead` takes a head
 *      signed by the admin key. No messaging service is needed.
 *
 *      What this contract cannot see: that the seal was spent, until someone
 *      calls `followSeal`. Signers must therefore stop signing for a turn before
 *      the holder spends the seal. See MULTICHAIN.md. Not audited.
 */
contract BINSTProcessV2 {
    using Bip340 for bytes32;

    enum StepStatus { Pending, Completed, Rejected }

    struct Config {
        string instanceInscriptionId; // "<txid>i<n>" of the process_instance inscription
        string templateInscriptionId; // "<txid>i<n>" of its template
        bytes32 sealTxid;             // output holding the instance inscription (internal byte order)
        uint32 sealVout;
        bytes32 adminKey;             // x-only key of the institution
        bytes32 l2Genesis;            // genesis block hash of this L2
        bytes32 btcNetwork;           // sha256 of the Bitcoin network name, see MULTICHAIN.md
        address verifier;             // IBitcoinVerifier for this L2
        uint64 startTurn;             // 0, or for a copy added later: turns registered before this seal
        bytes32 startRegistration;    // 0, or the digest of the last of those registrations
    }

    struct Step {
        string name;
        string actionType; // "payment" is the only type the contract treats specially
        bytes32 signer;    // x-only key that must sign; 0 = adminKey
    }

    struct StepState {
        StepStatus status;
        uint64 turn;
        uint64 timestamp;
        bytes32 signer;
        bytes32 dataHash;
    }

    /// @notice The record that a Bitcoin registration commits to.
    struct Registration {
        bytes32 instanceId;
        uint64 turn;
        bytes32 chainRef;
        bytes32 btcNetwork;
        bytes32 contractId; // address, left-padded to 32 bytes
        bytes32 codeHash;
        bytes32 stepsHash;
        uint64 fromStep;
        uint64 seq;
        bytes32 head;
        bytes32 prev;       // digest of the previous registration, 0 for the first
    }

    bytes32 private constant TAG_CHAIN = sha256("BINST/chain/v1");
    bytes32 private constant TAG_STEPS = sha256("BINST/steps/v1");
    bytes32 private constant TAG_START = sha256("BINST/start/v1");
    bytes32 private constant TAG_STEP_ID = sha256("BINST/step-id/v1");
    bytes32 private constant TAG_HEAD = sha256("BINST/head/v1");
    bytes32 private constant TAG_REGISTRATION = sha256("BINST/registration/v1");
    bytes32 private constant TAG_EXECUTE = sha256("BINST/execute/v1");
    bytes32 private constant TAG_CLOSE = sha256("BINST/close/v1");
    bytes32 private constant TAG_SYNC = sha256("BINST/sync/v1");
    bytes32 private constant TAG_WITHDRAW = sha256("BINST/withdraw/v1");

    // ── Identity (fixed) ─────────────────────────────────────────

    string public instanceInscriptionId;
    string public templateInscriptionId;
    bytes32 public immutable instanceId; // sha256(instanceInscriptionId)
    bytes32 public immutable adminKey;
    bytes32 public immutable chainRef;
    bytes32 public immutable btcNetwork;
    bytes32 public immutable stepsHash;
    IBitcoinVerifier public immutable verifier;
    Step[] public steps;

    // ── Position on Bitcoin ──────────────────────────────────────

    bytes32 public sealTxid;
    uint32 public sealVout;
    uint64 public turn;              // registrations so far, startTurn included
    bytes32 public lastRegistration; // digest of the latest one
    bytes32 public prevRegistration; // digest of the one before
    bool public pending;             // latest registration not yet used here
    bool public active;              // this contract may write

    // ── Latest known state (own steps, a registration or a sync) ─

    uint64 public seq;               // results recorded so far, rejections included
    uint64 public nextStep;
    bytes32 public head;
    mapping(uint256 => StepState) public stepStates; // results recorded by THIS contract

    uint256 public withdrawNonce;

    // ── Events ───────────────────────────────────────────────────

    event StepExecuted(
        bytes32 indexed stepId,
        uint64 indexed turn,
        bytes32 indexed chainRef,
        uint64 stepIndex,
        StepStatus status,
        bytes32 signer,
        uint64 seq,
        bytes32 head,
        string data
    );
    event ProcessCompleted(uint64 turn, bytes32 head);
    event SealFollowed(bytes32 indexed newSealTxid, uint64 turn, bytes32 registration);
    event Activated(uint64 indexed turn, uint64 fromStep, uint64 seq, bytes32 head);
    event TurnClosed(uint64 indexed turn, uint64 nextStep, uint64 seq, bytes32 head);
    event HeadSynced(uint64 indexed turn, uint64 nextStep, uint64 seq, bytes32 head);
    event Withdrawn(address indexed to, uint256 amount);

    constructor(Config memory c, Step[] memory _steps) {
        require(bytes(c.instanceInscriptionId).length > 0, "Instance inscription ID required");
        require(bytes(c.templateInscriptionId).length > 0, "Template inscription ID required");
        require(c.sealTxid != 0 && c.adminKey != 0 && c.l2Genesis != 0 && c.btcNetwork != 0, "Empty config");
        require(c.verifier.code.length > 0, "Verifier is not a contract");
        require((c.startTurn == 0) == (c.startRegistration == 0), "Turn and registration go together");
        require(_steps.length > 0, "Must have at least one step");

        instanceInscriptionId = c.instanceInscriptionId;
        templateInscriptionId = c.templateInscriptionId;
        sealTxid = c.sealTxid;
        sealVout = c.sealVout;
        turn = c.startTurn;
        lastRegistration = c.startRegistration;
        adminKey = c.adminKey;
        btcNetwork = c.btcNetwork;
        verifier = IBitcoinVerifier(c.verifier);
        chainRef = sha256(abi.encode(TAG_CHAIN, block.chainid, c.l2Genesis));

        bytes32 id = sha256(bytes(c.instanceInscriptionId));
        bytes32 sh = sha256(abi.encode(TAG_STEPS, _steps));
        instanceId = id;
        stepsHash = sh;
        head = sha256(abi.encode(TAG_START, id, sh));

        for (uint256 i = 0; i < _steps.length; i++) steps.push(_steps[i]);
    }

    // ── Bitcoin: whose turn is it ────────────────────────────────

    /**
     * @notice Prove that the seal was spent. Anyone may call this. It stops this
     *         contract from writing, whatever the spend says.
     * @param rawTx  the spending transaction, without witness data
     * @param proof  proof for this chain's verifier
     */
    function followSeal(bytes calldata rawTx, bytes calldata proof) external {
        (bool spends, bytes32 registration) = BitcoinTx.inspect(rawTx, sealTxid, sealVout);
        require(spends, "Does not spend the seal");
        bytes32 id = BitcoinTx.txid(rawTx);
        require(verifier.isConfirmed(id, proof), "Not confirmed on Bitcoin");

        sealTxid = id;
        sealVout = 0;
        active = false;
        pending = registration != 0;
        if (registration != 0) {
            turn++;
            prevRegistration = lastRegistration;
            lastRegistration = registration;
        }
        emit SealFollowed(id, turn, registration);
    }

    /**
     * @notice Start writing, if the latest registration names this contract.
     *         Anyone may call this; the record itself was approved on Bitcoin.
     */
    function activate(Registration calldata r) external {
        require(pending, "No registration waiting");
        require(registrationDigest(r) == lastRegistration, "Not the registered record");
        require(r.instanceId == instanceId, "Other instance");
        require(r.turn == turn, "Wrong turn");
        require(r.chainRef == chainRef, "Other chain");
        require(r.btcNetwork == btcNetwork, "Other Bitcoin network");
        require(r.contractId == bytes32(uint256(uint160(address(this)))), "Other contract");
        require(r.codeHash == address(this).codehash, "Other code");
        require(r.stepsHash == stepsHash, "Other steps");
        require(r.prev == prevRegistration, "Broken registration chain");
        require(r.fromStep <= steps.length, "Step out of range");
        // Never go back, and never accept a different history of the same length.
        require(r.seq >= seq && r.fromStep >= nextStep, "Would repeat steps");
        require(r.seq > seq || (r.head == head && r.fromStep == nextStep), "Different history");

        pending = false;
        active = true;
        seq = r.seq;
        nextStep = r.fromStep;
        head = r.head;
        emit Activated(r.turn, r.fromStep, r.seq, r.head);
    }

    /**
     * @notice Stop writing before a hand-over. The admin signs the final head, so
     *         the same signature closes the turn again if this L2 rolls back.
     */
    function closeTurn(Bip340.Sig calldata sig) external {
        require(active, "Not this chain's turn");
        require(adminKey.verify(closeDigest(), sig), "Bad signature");
        active = false;
        emit TurnClosed(turn, nextStep, seq, head);
    }

    // ── Steps ────────────────────────────────────────────────────

    /**
     * @notice Record the result of the current step.
     * @dev A rejection is recorded and moves the head, but the step stays open:
     *      it can be tried again with a new signature.
     *      A "payment" step may carry this chain's coin. The signer signs the
     *      exact amount; 0 is fine when the payment happened elsewhere.
     */
    function executeStep(StepStatus status, string calldata data, Bip340.Sig calldata sig) external payable {
        require(active, "Not this chain's turn");
        uint64 i = nextStep;
        require(i < steps.length, "Process already completed");
        require(status != StepStatus.Pending, "Cannot set status to Pending");
        if (msg.value > 0) {
            require(
                status == StepStatus.Completed && keccak256(bytes(steps[i].actionType)) == keccak256("payment"),
                "Step takes no payment"
            );
        }

        bytes32 dataHash = sha256(bytes(data));
        bytes32 signer = stepSigner(i);
        require(signer.verify(executeDigest(status, dataHash, msg.value), sig), "Bad signature");

        bytes32 id = stepId(i);
        seq++;
        head = sha256(abi.encode(TAG_HEAD, head, id, status, dataHash, signer, msg.value, chainRef, turn));
        stepStates[i] = StepState(status, turn, uint64(block.timestamp), signer, dataHash);
        if (status == StepStatus.Completed) nextStep = i + 1;

        emit StepExecuted(id, turn, chainRef, i, status, signer, seq, head, data);
        if (nextStep == steps.length) emit ProcessCompleted(turn, head);
    }

    // ── Mirror ───────────────────────────────────────────────────

    /**
     * @notice Update this copy while another chain is writing.
     * @dev Trust: the admin key. If it signs two histories, two mirrors can
     *      disagree until the next registration, which then fails to activate
     *      on the copy that was told something else.
     */
    function syncHead(uint64 _turn, uint64 _nextStep, uint64 _seq, bytes32 _head, Bip340.Sig calldata sig) external {
        require(!active, "This chain is writing");
        require(_turn >= turn, "Old turn");
        require(_seq > seq && _nextStep >= nextStep && _nextStep <= steps.length, "Old or invalid head");
        require(adminKey.verify(syncDigest(_turn, _nextStep, _seq, _head), sig), "Bad signature");
        nextStep = _nextStep;
        seq = _seq;
        head = _head;
        emit HeadSynced(_turn, _nextStep, _seq, _head);
    }

    // ── Funds ────────────────────────────────────────────────────

    /// @notice Send collected payments out. Works in any state, signed by the admin.
    function withdraw(address payable to, uint256 amount, Bip340.Sig calldata sig) external {
        require(to != address(0), "Zero recipient");
        require(adminKey.verify(withdrawDigest(to, amount), sig), "Bad signature");
        withdrawNonce++;
        emit Withdrawn(to, amount);
        (bool ok, ) = to.call{value: amount}("");
        require(ok, "Transfer failed");
    }

    // ── What to sign ─────────────────────────────────────────────

    function executeDigest(StepStatus status, bytes32 dataHash, uint256 value) public view returns (bytes32) {
        return sha256(
            abi.encode(TAG_EXECUTE, chainRef, address(this), instanceId, turn, seq, nextStep, status, dataHash, value, head)
        );
    }

    function closeDigest() public view returns (bytes32) {
        return sha256(abi.encode(TAG_CLOSE, chainRef, address(this), instanceId, turn, seq, nextStep, head));
    }

    function syncDigest(uint64 _turn, uint64 _nextStep, uint64 _seq, bytes32 _head) public view returns (bytes32) {
        return sha256(abi.encode(TAG_SYNC, chainRef, address(this), instanceId, _turn, _nextStep, _seq, _head));
    }

    function withdrawDigest(address to, uint256 amount) public view returns (bytes32) {
        return sha256(abi.encode(TAG_WITHDRAW, chainRef, address(this), instanceId, to, amount, withdrawNonce));
    }

    function registrationDigest(Registration calldata r) public pure returns (bytes32) {
        return sha256(abi.encode(TAG_REGISTRATION, r));
    }

    // ── Views ────────────────────────────────────────────────────

    /// @notice Same ID for the same step on every chain.
    function stepId(uint64 index) public view returns (bytes32) {
        return sha256(abi.encode(TAG_STEP_ID, instanceId, index));
    }

    function stepSigner(uint256 index) public view returns (bytes32) {
        bytes32 k = steps[index].signer;
        return k == 0 ? adminKey : k;
    }

    function totalSteps() external view returns (uint256) {
        return steps.length;
    }

    function isCompleted() external view returns (bool) {
        return nextStep == steps.length;
    }
}
