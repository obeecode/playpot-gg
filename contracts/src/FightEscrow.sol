// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

/// EIP-2612 permit with the signature as one bytes value (Circle's USDC offers this form too) and the allowance getter.
interface IPermitToken {
    function permit(address owner, address spender, uint256 value, uint256 deadline, bytes calldata signature) external;
    function allowance(address owner, address spender) external view returns (uint256);
}

/// Escrow for 1v1 real-time Fight matches (testnet v0).
///
/// A real-time match cannot be replayed on-chain, so this contract does not try to judge it. The referee replays the recorded
/// match off-chain and signs a verdict; anyone can verify that record and replay. The chain enforces the money rules:
///  - settle() with the referee's signature opens a challenge window; finalize() pays after it. If player 1, player 2 and the
///    referee all sign the same result, it pays at once.
///  - dispute() inside the window freezes the funds and posts a bond. The arbiter (a trusted address for now, replaced by
///    fraud proofs or an attested referee before launch) calls resolve(). If the arbiter stays silent, timeoutDispute()
///    refunds both stakes and returns the bond.
///  - concede() lets a player forfeit at any time while the match is active.
///  - abort() refunds both stakes if nothing settled by the deadline.
/// Outcomes: 1 player 1 wins, 2 player 2 wins, 3 void (both stakes back, no rake), 4 player 1 defaulted, 5 player 2 defaulted (a player
/// left and did not come back). A default pays out by the penalty both players agreed to when the match started: none (both stakes
/// back) or a share of the defaulter's stake, which goes to the other player less PlayPot's fee on the penalty. No rake on a default.
/// Payouts are credited and pulled with claim(). No proxies. Pause only stops new offers and challenges.
contract FightEscrow {
    enum Status {
        None,
        Active,
        Proposed,
        Disputed,
        Settled
    }

    uint8 internal constant O_P1 = 1;
    uint8 internal constant O_P2 = 2;
    uint8 internal constant O_VOID = 3;
    uint8 internal constant O_P1_DEFAULT = 4;
    uint8 internal constant O_P2_DEFAULT = 5;
    uint8 internal constant O_MAX = 5;

    /// The most a match may take from a defaulter, and PlayPot's share of whatever is taken (10% of the penalty only).
    uint16 public constant MAX_PENALTY_BPS = 5000;
    uint16 public constant PENALTY_FEE_BPS = 1000;

    uint16 public constant MAX_RAKE_BPS = 1000;

    bytes32 public constant RESULT_TYPEHASH =
        keccak256("FightResult(uint256 matchId,uint8 outcome,bytes32 record,uint8 p1Score,uint8 p2Score)");
    /// What a player signs to take their winnings out to any address, without sending a transaction or holding gas.
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address account,address to,uint256 amount,uint256 nonce,uint256 deadline)");
    /// The USDC authorization a player signs to stake carries a nonce that is the hash of the exact offer or challenge it pays for.
    /// The token will only accept it from this contract, so a relayer can submit it but cannot change what it pays for.
    bytes32 public constant OFFER_INTENT_TYPEHASH = keccak256("PlayPotFightOffer(address escrow,address creator,uint256 stake,uint64 expiry,address sessionKey)");
    bytes32 public constant CHALLENGE_INTENT_TYPEHASH = keccak256("PlayPotFightChallenge(address escrow,uint256 id,address challenger,address sessionKey)");
    bytes32 public constant START_INTENT_TYPEHASH = keccak256(
        "PlayPotFightStart(address escrow,address creator,address challenger,uint256 stake,address creatorKey,address challengerKey,uint64 validBefore,bytes32 salt,uint16 penaltyBps)"
    );
    bytes32 public constant CANCEL_TYPEHASH = keccak256("CancelOffer(uint256 id,uint256 deadline)");
    bytes32 public constant CONCEDE_TYPEHASH = keccak256("Concede(uint256 id,address player,uint256 deadline)");
    bytes32 public constant DISPUTE_INTENT_TYPEHASH = keccak256("PlayPotFightDispute(address escrow,uint256 id,address player)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct Config {
        address token;
        address referee;
        address arbiter;
        address treasury;
        uint64 challengeWindow; // how long the loser has to dispute a proposed result
        uint64 matchDuration; // the longest a match may run before abort() becomes possible (with abortGrace)
        uint64 abortGrace;
        uint64 arbiterWindow; // how long the arbiter has to rule on a dispute
        uint256 disputeBond;
        uint256 minStake;
        uint256 maxStake;
    }

    /// A USDC authorization (EIP-3009) the player signed: valid between the two times, with the signature itself.
    struct Auth {
        uint256 validAfter;
        uint256 validBefore;
        bytes signature;
    }

    /// What the referee signs about a finished match.
    struct Verdict {
        uint8 outcome; // 1 player 1 wins, 2 player 2 wins, 3 void, 4 player 1 defaulted, 5 player 2 defaulted
        bytes32 record; // head hash of the referee's signed match record
        uint8 p1Score;
        uint8 p2Score;
    }

    struct Offer {
        address creator;
        address sessionKey;
        uint256 stake;
        uint64 expiry;
        bool open;
    }

    /// What two players agree to when a staked match starts. Both sign a USDC authorization whose nonce is the hash of these terms,
    /// so a stake can only ever be taken for exactly this match, and only when both stakes are taken in the same call.
    struct Terms {
        address creator;
        address challenger;
        address creatorKey;
        address challengerKey;
        uint256 stake;
        uint64 validBefore;
        bytes32 salt;
        uint16 penaltyBps; // what a player who walks out of the match loses: 0 (nothing, both stakes back) up to MAX_PENALTY_BPS of their stake
    }

    struct Match {
        address p1;
        address p2;
        address key1; // each player's per-match key: it signs the player's join to the relay and, optionally, a result
        address key2;
        address referee;
        address arbiter;
        uint256 stake;
        uint16 rakeBps;
        uint16 penaltyBps;
        Status status;
        uint64 deadline;
        uint64 windowEnd; // end of the challenge window while Proposed, the arbiter's deadline while Disputed
        uint8 outcome; // the proposed outcome
        bytes32 record; // head hash of the referee's signed match record
        uint8 p1Score;
        uint8 p2Score;
        address disputer;
        uint256 bond;
    }

    IERC20Minimal public immutable token;
    address public immutable treasury;
    uint256[] internal _rakeFloors; // pot sizes (both stakes together) where each rake tier starts; the first is 0
    uint16[] internal _rakeTiers; // the rake in basis points for each tier
    uint64 public immutable challengeWindow;
    uint64 public immutable matchDuration;
    uint64 public immutable abortGrace;
    uint64 public immutable arbiterWindow;
    uint256 public immutable disputeBond;
    uint256 public immutable minStake;
    uint256 public immutable maxStake;
    bytes32 public immutable domainSeparator;

    address public owner;
    address public referee;
    address public arbiter;
    bool public paused;
    uint256 public nextId = 1;
    uint256 public totalCredited;

    mapping(uint256 => Offer) public offers;
    mapping(uint256 => Match) internal _matches;
    mapping(address => uint256) public claimable;
    mapping(address => uint256) public claimNonce; // replay protection for claimWithSignature

    event OfferCreated(uint256 indexed id, address indexed creator, uint256 stake, uint64 expiry, address sessionKey);
    event OfferCancelled(uint256 indexed id);
    event Challenged(uint256 indexed id, address indexed p1, address indexed p2, address key1, address key2, uint256 stake, address referee);
    event Proposed(uint256 indexed id, uint8 outcome, bytes32 record, uint8 p1Score, uint8 p2Score, uint64 windowEnd);
    event Disputed(uint256 indexed id, address indexed disputer, uint64 arbiterEnd);
    event Conceded(uint256 indexed id, address indexed loser);
    event Settled(uint256 indexed id, uint8 outcome);
    event Aborted(uint256 indexed id);
    event Claimed(address indexed who, uint256 amount);
    event ClaimedTo(address indexed account, address indexed to, uint256 amount);

    error NotOwner();
    error PausedErr();
    error BadParam();
    error WrongStatus();
    error TooEarly();
    error TooLate();
    error NotPlayer();
    error NotArbiter();
    error BadSignature();
    error NotReferee();
    error TransferFailed();

    constructor(Config memory c, uint256[] memory floors, uint16[] memory bps) {
        if (
            c.token == address(0) || c.treasury == address(0) || c.referee == address(0)
                || c.arbiter == address(0)
        ) revert BadParam();
        if (c.challengeWindow == 0 || c.matchDuration == 0 || c.arbiterWindow == 0) revert BadParam();
        if (c.minStake == 0 || c.maxStake < c.minStake) revert BadParam();
        token = IERC20Minimal(c.token);
        referee = c.referee;
        arbiter = c.arbiter;
        treasury = c.treasury;
        if (floors.length == 0 || floors.length != bps.length || floors[0] != 0) revert BadParam();
        for (uint256 i = 0; i < floors.length; i++) {
            if (bps[i] > MAX_RAKE_BPS || (i > 0 && floors[i] <= floors[i - 1])) revert BadParam();
        }
        _rakeFloors = floors;
        _rakeTiers = bps;
        challengeWindow = c.challengeWindow;
        matchDuration = c.matchDuration;
        abortGrace = c.abortGrace;
        arbiterWindow = c.arbiterWindow;
        disputeBond = c.disputeBond;
        minStake = c.minStake;
        maxStake = c.maxStake;
        owner = msg.sender;
        domainSeparator = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("PlayPotFight"), keccak256("1"), block.chainid, address(this))
        );
    }

    // ---------------------------------------------------------------- admin

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// Pausing stops new offers and challenges only. Everything that settles or refunds keeps working.
    function setPaused(bool p) external onlyOwner {
        paused = p;
    }

    /// Applies to matches challenged after the change; live matches keep the referee they started with.
    function setReferee(address r) external onlyOwner {
        if (r == address(0)) revert BadParam();
        referee = r;
    }

    /// Same for the arbiter.
    function setArbiter(address a) external onlyOwner {
        if (a == address(0)) revert BadParam();
        arbiter = a;
    }

    function transferOwnership(address o) external onlyOwner {
        owner = o;
    }

    // --------------------------------------------------------------- offers

    function createOffer(uint256 stake, uint64 expiry, address sessionKey) external returns (uint256 id) {
        id = _openOffer(msg.sender, stake, expiry, sessionKey);
        _pull(msg.sender, stake);
    }

    /// The gasless version: the creator signs a USDC authorization (EIP-3009) and anyone, normally our relayer, submits it.
    function createOfferWithAuthorization(address creator, uint256 stake, uint64 expiry, address sessionKey, Auth calldata auth)
        external
        returns (uint256 id)
    {
        id = _openOffer(creator, stake, expiry, sessionKey);
        bytes32 nonce = offerNonce(creator, stake, expiry, sessionKey);
        IERC3009(address(token)).receiveWithAuthorization(creator, address(this), stake, auth.validAfter, auth.validBefore, nonce, auth.signature);
    }

    function offerNonce(address creator, uint256 stake, uint64 expiry, address sessionKey) public view returns (bytes32) {
        return keccak256(abi.encode(OFFER_INTENT_TYPEHASH, address(this), creator, stake, expiry, sessionKey));
    }

    function challengeNonce(uint256 id, address challenger, address sessionKey) public view returns (bytes32) {
        return keccak256(abi.encode(CHALLENGE_INTENT_TYPEHASH, address(this), id, challenger, sessionKey));
    }

    function _openOffer(address creator, uint256 stake, uint64 expiry, address sessionKey) internal returns (uint256 id) {
        if (paused) revert PausedErr();
        if (creator == address(0) || stake < minStake || stake > maxStake || sessionKey == address(0) || expiry <= block.timestamp) revert BadParam();
        id = nextId++;
        offers[id] = Offer(creator, sessionKey, stake, expiry, true);
        emit OfferCreated(id, creator, stake, expiry, sessionKey);
    }

    function cancelOffer(uint256 id) external {
        if (offers[id].creator != msg.sender) revert NotPlayer();
        _cancelOffer(id);
    }

    /// Gasless: the creator signs the cancellation and anyone submits it. The refund still only becomes claimable by the creator.
    function cancelOfferWithSignature(uint256 id, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert TooLate();
        address creator = offers[id].creator;
        if (!_validSignature(creator, _typedDigest(keccak256(abi.encode(CANCEL_TYPEHASH, id, deadline))), signature)) revert BadSignature();
        _cancelOffer(id);
    }

    function _cancelOffer(uint256 id) internal {
        Offer storage o = offers[id];
        if (!o.open) revert WrongStatus();
        o.open = false;
        _credit(o.creator, o.stake);
        emit OfferCancelled(id);
    }

    /// The rake for a pot: the tier whose floor is the highest one at or below the pot. Fixed for a match when it starts.
    function rakeBpsFor(uint256 pot) public view returns (uint16) {
        uint256 i = _rakeFloors.length;
        while (i > 1 && pot < _rakeFloors[i - 1]) i--;
        return _rakeTiers[i - 1];
    }

    function rakeTiers() external view returns (uint256[] memory floors, uint16[] memory bps) {
        return (_rakeFloors, _rakeTiers);
    }

    /// One atomic call: pulls the challenger's matching stake and starts the match.
    function challenge(uint256 id, address sessionKey) external {
        uint256 stake = _startMatch(id, msg.sender, sessionKey);
        _pull(msg.sender, stake);
    }

    /// The gasless version: the challenger signs a USDC authorization (EIP-3009) and anyone, normally our relayer, submits it.
    function challengeWithAuthorization(uint256 id, address challenger, address sessionKey, Auth calldata auth) external {
        uint256 stake = _startMatch(id, challenger, sessionKey);
        bytes32 nonce = challengeNonce(id, challenger, sessionKey);
        IERC3009(address(token)).receiveWithAuthorization(challenger, address(this), stake, auth.validAfter, auth.validBefore, nonce, auth.signature);
    }

    function _startMatch(uint256 id, address challenger, address sessionKey) internal returns (uint256 stake) {
        if (paused) revert PausedErr();
        Offer storage o = offers[id];
        if (!o.open) revert WrongStatus();
        if (block.timestamp > o.expiry) revert TooLate();
        if (challenger == address(0) || challenger == o.creator || sessionKey == address(0) || sessionKey == o.sessionKey) revert BadParam();
        o.open = false;
        stake = o.stake;
        _begin(id, o.creator, challenger, o.sessionKey, sessionKey, stake, 0);
    }

    function _begin(uint256 id, address p1, address p2, address key1, address key2, uint256 stake, uint16 penaltyBps) internal {
        Match storage m = _matches[id];
        m.p1 = p1;
        m.p2 = p2;
        m.key1 = key1;
        m.key2 = key2;
        m.referee = referee;
        m.arbiter = arbiter;
        m.stake = stake;
        m.rakeBps = rakeBpsFor(stake * 2);
        m.penaltyBps = penaltyBps;
        m.status = Status.Active;
        m.deadline = uint64(block.timestamp) + matchDuration + abortGrace;
        emit Challenged(id, p1, p2, key1, key2, stake, m.referee);
    }

    // ------------------------------------------------- start with two signatures

    /// The nonce both players' USDC authorizations must carry for these exact terms.
    function startNonce(Terms calldata t) public view returns (bytes32) {
        return keccak256(
            abi.encode(START_INTENT_TYPEHASH, address(this), t.creator, t.challenger, t.stake, t.creatorKey, t.challengerKey, t.validBefore, t.salt, t.penaltyBps)
        );
    }

    /// Nothing is locked while players browse, offer or accept. When both press Start, each has signed a USDC payment for these exact
    /// terms, and this one call takes both stakes and starts the match, so nobody can be left locked in alone. Anyone may submit it
    /// (normally our relayer, which pays the gas); it cannot change a term, because the terms are inside what each player signed.
    function startWithAuthorizations(Terms calldata t, Auth calldata creatorAuth, Auth calldata challengerAuth) external returns (uint256 id) {
        if (paused) revert PausedErr();
        if (
            t.creator == address(0) || t.challenger == address(0) || t.creator == t.challenger || t.creatorKey == address(0)
                || t.challengerKey == address(0) || t.creatorKey == t.challengerKey || t.stake < minStake || t.stake > maxStake
                || t.penaltyBps > MAX_PENALTY_BPS
        ) revert BadParam();
        if (block.timestamp > t.validBefore) revert TooLate();
        if (creatorAuth.validBefore != t.validBefore || challengerAuth.validBefore != t.validBefore) revert BadParam();
        id = nextId++;
        _begin(id, t.creator, t.challenger, t.creatorKey, t.challengerKey, t.stake, t.penaltyBps);
        bytes32 nonce = startNonce(t);
        IERC3009 tk = IERC3009(address(token));
        tk.receiveWithAuthorization(t.creator, address(this), t.stake, creatorAuth.validAfter, t.validBefore, nonce, creatorAuth.signature);
        tk.receiveWithAuthorization(t.challenger, address(this), t.stake, challengerAuth.validAfter, t.validBefore, nonce, challengerAuth.signature);
    }

    // ------------------------------------------------- weekly play session

    /// A player signs ONE token permit a week. The permit's spender is a small "pocket" contract at an address worked out from the
    /// session's rules (owner, session key, daily limit, expiry), so signing the permit to that address is also agreeing to those rules,
    /// and nothing else is needed. Only this escrow can use the pocket, and only with the session key's signature, inside the daily limit
    /// and before the expiry. The key can only sign "start this exact match": stakes leave the player's wallet and winnings return to it.
    bytes32 public constant END_SESSION_TYPEHASH = keccak256("PlayPotEndSession(address escrow,address owner,uint256 nonce)");
    /// What the session key signs for each player to start a match: the same terms the USDC-authorization path signs, under its own hash.
    bytes32 public constant START_SESSION_TYPEHASH = keccak256(
        "PlayPotFightStartBySession(address escrow,address creator,address challenger,uint256 stake,address creatorKey,address challengerKey,uint64 validBefore,bytes32 salt,uint16 penaltyBps)"
    );
    uint64 public constant MAX_SESSION = 7 days;

    struct Session {
        address key;
        uint256 dailyCap; // the most this player's stakes may add up to in one UTC day
        uint64 expiry;
        address pocket;
    }

    mapping(address => Session) public sessions;
    mapping(address => uint256) public sessionNonce; // replay protection for endSession signatures
    mapping(address => mapping(uint256 => uint256)) public spentOnDay; // owner => day number => stakes taken
    mapping(bytes32 => bool) public startUsed;

    event SessionOpened(address indexed owner, address indexed key, uint256 dailyCap, uint64 expiry, address pocket);
    event SessionEnded(address indexed owner);

    /// The address the player's permit must name as spender for these rules. Nothing is deployed there until the session opens.
    function pocketFor(address owner_, address key, uint256 dailyCap, uint64 expiry) public view returns (address) {
        bytes32 salt = keccak256(abi.encode(owner_, key, dailyCap, expiry));
        bytes32 h = keccak256(
            abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(abi.encodePacked(type(SessionPocket).creationCode, abi.encode(address(this), address(token)))))
        );
        return address(uint160(uint256(h)));
    }

    function endSessionDigest(address owner, uint256 nonce) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(END_SESSION_TYPEHASH, address(this), owner, nonce)));
    }

    function startSessionDigest(Terms calldata t) public view returns (bytes32) {
        return _typed(
            keccak256(
                abi.encode(START_SESSION_TYPEHASH, address(this), t.creator, t.challenger, t.stake, t.creatorKey, t.challengerKey, t.validBefore, t.salt, t.penaltyBps)
            )
        );
    }

    /// Turns on a play session from the player's one permit (a signature on the token, naming `pocketFor(...)` as spender, for at
    /// least the daily limit and no later than the expiry). Anyone may submit it (normally our relayer, so the player needs no ETH).
    /// The permit is the only proof needed: it only verifies if the player signed for exactly this pocket, and so for exactly these rules.
    function openSession(
        address owner_,
        address key,
        uint256 dailyCap,
        uint64 expiry,
        uint256 permitValue,
        bytes calldata permitSig
    ) external {
        if (paused) revert PausedErr();
        if (key == address(0) || owner_ == address(0) || key == owner_) revert BadParam();
        if (dailyCap < minStake || permitValue < dailyCap || expiry <= block.timestamp || expiry > block.timestamp + MAX_SESSION) revert BadParam();
        address pocket = address(new SessionPocket{salt: keccak256(abi.encode(owner_, key, dailyCap, expiry))}(address(this), address(token)));
        IPermitToken(address(token)).permit(owner_, pocket, permitValue, expiry, permitSig); // reverts unless the player signed for this pocket
        sessions[owner_] = Session(key, dailyCap, expiry, pocket);
        emit SessionOpened(owner_, key, dailyCap, expiry, pocket);
    }

    /// Ends a session at once. The player may call it, or anyone may submit the player's signature (no ETH needed). Money already
    /// in matches is unaffected; what is left of the token allowance can no longer be used, because only a live session can reach the pocket.
    function endSession(address owner_, bytes calldata sig) external {
        if (msg.sender != owner_) {
            if (_recover(endSessionDigest(owner_, sessionNonce[owner_]), sig) != owner_) revert BadSignature();
        }
        sessionNonce[owner_]++;
        delete sessions[owner_];
        emit SessionEnded(owner_);
    }

    /// Starts a match for two players who each have a live session: each session key has signed these exact terms. Takes both stakes in
    /// the same call, so nobody can be left locked in alone. Refuses a start that would pass either player's daily limit.
    function startWithSessions(Terms calldata t, bytes calldata creatorSig, bytes calldata challengerSig) external returns (uint256 id) {
        if (paused) revert PausedErr();
        if (
            t.creator == address(0) || t.challenger == address(0) || t.creator == t.challenger || t.creatorKey == address(0)
                || t.challengerKey == address(0) || t.creatorKey == t.challengerKey || t.stake < minStake || t.stake > maxStake
                || t.penaltyBps > MAX_PENALTY_BPS
        ) revert BadParam();
        if (block.timestamp > t.validBefore) revert TooLate();
        bytes32 used = startNonce(t);
        if (startUsed[used]) revert WrongStatus();
        startUsed[used] = true;
        bytes32 digest = startSessionDigest(t);
        _useSession(t.creator, digest, creatorSig, t.stake);
        _useSession(t.challenger, digest, challengerSig, t.stake);
        id = nextId++;
        _begin(id, t.creator, t.challenger, t.creatorKey, t.challengerKey, t.stake, t.penaltyBps);
        SessionPocket(sessions[t.creator].pocket).pull(t.creator, t.stake);
        SessionPocket(sessions[t.challenger].pocket).pull(t.challenger, t.stake);
    }

    function _useSession(address player, bytes32 digest, bytes calldata sig, uint256 stake) internal {
        Session memory s = sessions[player];
        if (s.key == address(0) || block.timestamp >= s.expiry) revert TooLate();
        if (_recover(digest, sig) != s.key) revert BadSignature();
        uint256 day = block.timestamp / 1 days;
        uint256 spent = spentOnDay[player][day] + stake;
        if (spent > s.dailyCap) revert BadParam();
        spentOnDay[player][day] = spent;
    }

    function _typed(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    // ----------------------------------------------------------- settlement

    /// The referee's signature is required. Empty signature bytes mean "absent"; any non-empty signature must be valid.
    /// All three signatures: paid at once. Referee only (or with one player): a proposal that opens the challenge window.
    function settle(uint256 id, Verdict calldata v, bytes calldata sig1, bytes calldata sig2, bytes calldata sigRef) external {
        Match storage m = _matches[id];
        if (m.status != Status.Active && m.status != Status.Proposed) revert WrongStatus();
        if (v.outcome < O_P1 || v.outcome > O_MAX) revert BadParam();

        bytes32 digest = resultDigest(id, v.outcome, v.record, v.p1Score, v.p2Score);
        bool ok1 = _check(digest, sig1, m.key1);
        bool ok2 = _check(digest, sig2, m.key2);
        if (!_check(digest, sigRef, m.referee)) revert NotReferee();

        if (ok1 && ok2) {
            _finish(id, m, v.outcome);
            return;
        }
        if (m.status != Status.Active) revert WrongStatus();

        m.status = Status.Proposed;
        m.outcome = v.outcome;
        m.record = v.record;
        m.p1Score = v.p1Score;
        m.p2Score = v.p2Score;
        m.windowEnd = uint64(block.timestamp) + challengeWindow;
        emit Proposed(id, v.outcome, v.record, v.p1Score, v.p2Score, m.windowEnd);
    }

    function finalize(uint256 id) external {
        Match storage m = _matches[id];
        if (m.status != Status.Proposed) revert WrongStatus();
        if (block.timestamp < m.windowEnd) revert TooEarly();
        _finish(id, m, m.outcome);
    }

    /// A player who believes the proposed result is wrong freezes the funds and posts the bond. The arbiter then rules.
    function dispute(uint256 id) external {
        _dispute(id, msg.sender);
        if (disputeBond > 0) _pull(msg.sender, disputeBond);
    }

    /// Gasless: the player signs a USDC authorization for the bond, sealed to this exact dispute. It needs a bond, because the
    /// bond payment is what proves the player asked for it (otherwise anyone could freeze a match in someone's name).
    function disputeWithAuthorization(uint256 id, address player, Auth calldata auth) external {
        if (disputeBond == 0) revert BadParam();
        _dispute(id, player);
        bytes32 nonce = keccak256(abi.encode(DISPUTE_INTENT_TYPEHASH, address(this), id, player));
        IERC3009(address(token)).receiveWithAuthorization(player, address(this), disputeBond, auth.validAfter, auth.validBefore, nonce, auth.signature);
    }

    function disputeNonce(uint256 id, address player) external view returns (bytes32) {
        return keccak256(abi.encode(DISPUTE_INTENT_TYPEHASH, address(this), id, player));
    }

    function _dispute(uint256 id, address who) internal {
        Match storage m = _matches[id];
        if (m.status != Status.Proposed) revert WrongStatus();
        if (block.timestamp >= m.windowEnd) revert TooLate();
        if (who != m.p1 && who != m.p2) revert NotPlayer();
        m.status = Status.Disputed;
        m.disputer = who;
        m.bond = disputeBond;
        m.windowEnd = uint64(block.timestamp) + arbiterWindow;
        emit Disputed(id, who, m.windowEnd);
    }

    /// The arbiter's ruling. If it matches the disputed proposal the disputer loses the bond to the other player; otherwise
    /// the bond is returned.
    function resolve(uint256 id, uint8 outcome) external {
        Match storage m = _matches[id];
        if (m.status != Status.Disputed) revert WrongStatus();
        if (msg.sender != m.arbiter) revert NotArbiter();
        if (block.timestamp >= m.windowEnd) revert TooLate();
        if (outcome < O_P1 || outcome > O_MAX) revert BadParam();
        uint256 bond = m.bond;
        address disputer = m.disputer;
        bool disputerWrong = outcome == m.outcome;
        _finish(id, m, outcome);
        if (bond > 0) _credit(disputerWrong ? (disputer == m.p1 ? m.p2 : m.p1) : disputer, bond);
    }

    /// The arbiter did not rule in time: both stakes back, the bond back, no rake.
    function timeoutDispute(uint256 id) external {
        Match storage m = _matches[id];
        if (m.status != Status.Disputed) revert WrongStatus();
        if (block.timestamp < m.windowEnd) revert TooEarly();
        m.status = Status.Settled;
        _credit(m.p1, m.stake);
        _credit(m.p2, m.stake);
        if (m.bond > 0) _credit(m.disputer, m.bond);
        emit Aborted(id);
    }

    /// A player gives up: the other wins, with the normal rake. Only while the match is active (no result proposed yet).
    function concede(uint256 id) external {
        _concede(id, msg.sender);
    }

    /// Gasless: the player signs "I concede match id" and anyone submits it.
    function concedeWithSignature(uint256 id, address player, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert TooLate();
        if (!_validSignature(player, _typedDigest(keccak256(abi.encode(CONCEDE_TYPEHASH, id, player, deadline))), signature)) revert BadSignature();
        _concede(id, player);
    }

    function _concede(uint256 id, address who) internal {
        Match storage m = _matches[id];
        if (m.status != Status.Active) revert WrongStatus();
        if (who != m.p1 && who != m.p2) revert NotPlayer();
        emit Conceded(id, who);
        _finish(id, m, who == m.p1 ? O_P2 : O_P1);
    }

    /// Nothing settled by the deadline: anyone can refund both stakes. No rake.
    function abort(uint256 id) external {
        Match storage m = _matches[id];
        if (m.status != Status.Active) revert WrongStatus();
        if (block.timestamp <= m.deadline) revert TooEarly();
        m.status = Status.Settled;
        _credit(m.p1, m.stake);
        _credit(m.p2, m.stake);
        emit Aborted(id);
    }

    function claim() external returns (uint256 amount) {
        amount = _takeClaimable(msg.sender);
        _push(msg.sender, amount);
        emit Claimed(msg.sender, amount);
    }

    /// Pays an account's winnings to that same account. Anyone may call it (our relayer does, once a result is final), so winners
    /// receive their money without doing anything. It can only ever pay the account itself.
    function claimFor(address account) external returns (uint256 amount) {
        amount = _takeClaimable(account);
        _push(account, amount);
        emit Claimed(account, amount);
    }

    /// Gasless cash-out: the account signs "pay my winnings of exactly this amount to this address" and anyone may submit it.
    /// The destination and amount are in the signature, so the submitter cannot redirect the money. Works for ordinary
    /// wallets (ECDSA) and for smart-contract wallets (ERC-1271).
    function claimWithSignature(address account, address to, uint256 amount, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert TooLate();
        if (to == address(0) || to == address(this)) revert BadParam();
        if (amount == 0 || claimable[account] != amount) revert BadParam();
        bytes32 digest = _typedDigest(keccak256(abi.encode(CLAIM_TYPEHASH, account, to, amount, claimNonce[account], deadline)));
        if (!_validSignature(account, digest, signature)) revert BadSignature();
        claimNonce[account]++;
        _takeClaimable(account);
        _push(to, amount);
        emit Claimed(account, amount);
        emit ClaimedTo(account, to, amount);
    }

    function _typedDigest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function _takeClaimable(address who) internal returns (uint256 amount) {
        amount = claimable[who];
        if (amount == 0) revert BadParam();
        claimable[who] = 0;
        totalCredited -= amount;
    }

    /// ECDSA for ordinary accounts, ERC-1271 for contract wallets.
    function _validSignature(address signer, bytes32 digest, bytes calldata sig) internal view returns (bool) {
        if (signer.code.length == 0) return _recover(digest, sig) == signer;
        (bool ok, bytes memory ret) = signer.staticcall(abi.encodeWithSelector(0x1626ba7e, digest, sig));
        return ok && ret.length >= 32 && bytes4(ret) == 0x1626ba7e;
    }

    // ---------------------------------------------------------------- views

    function getMatch(uint256 id) external view returns (Match memory) {
        return _matches[id];
    }

    function resultDigest(uint256 id, uint8 outcome, bytes32 record, uint8 p1Score, uint8 p2Score) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01", domainSeparator, keccak256(abi.encode(RESULT_TYPEHASH, id, outcome, record, p1Score, p2Score))
            )
        );
    }

    // ------------------------------------------------------------- internals

    function _finish(uint256 id, Match storage m, uint8 outcome) internal {
        m.status = Status.Settled;
        uint256 stake = m.stake;
        if (outcome == O_VOID || ((outcome == O_P1_DEFAULT || outcome == O_P2_DEFAULT) && m.penaltyBps == 0)) {
            // Void, or a default in a match with no penalty: both stakes back, no rake.
            _credit(m.p1, stake);
            _credit(m.p2, stake);
        } else if (outcome == O_P1_DEFAULT || outcome == O_P2_DEFAULT) {
            // The defaulter loses the agreed share of their stake. The other player gets their own stake back plus that share, less
            // PlayPot's fee on the penalty only. There is no winner, so there is no rake.
            uint256 penalty = (stake * m.penaltyBps) / 10_000;
            uint256 fee = (penalty * PENALTY_FEE_BPS) / 10_000;
            (address defaulter, address stayer) = outcome == O_P1_DEFAULT ? (m.p1, m.p2) : (m.p2, m.p1);
            _credit(defaulter, stake - penalty);
            _credit(stayer, stake + penalty - fee);
            if (fee > 0) _credit(treasury, fee);
        } else {
            uint256 pot = stake * 2;
            uint256 rake = (pot * m.rakeBps) / 10_000;
            _credit(outcome == O_P1 ? m.p1 : m.p2, pot - rake);
            if (rake > 0) _credit(treasury, rake);
        }
        emit Settled(id, outcome);
    }

    function _check(bytes32 digest, bytes calldata sig, address expected) internal pure returns (bool) {
        if (sig.length == 0) return false;
        if (_recover(digest, sig) != expected) revert BadSignature();
        return true;
    }

    function _recover(bytes32 digest, bytes memory sig) internal pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    function _credit(address to, uint256 amount) internal {
        claimable[to] += amount;
        totalCredited += amount;
    }

    function _pull(address from, uint256 amount) internal {
        (bool ok, bytes memory ret) =
            address(token).call(abi.encodeCall(IERC20Minimal.transferFrom, (from, address(this), amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _push(address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/// Holds a player's weekly token allowance. Only the escrow that created it can use it.
contract SessionPocket {
    address public immutable escrow;
    address public immutable token;

    constructor(address escrow_, address token_) {
        escrow = escrow_;
        token = token_;
    }

    function pull(address from, uint256 amount) external {
        require(msg.sender == escrow, "only the escrow");
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transferFrom, (from, escrow, amount)));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "pull failed");
    }
}
