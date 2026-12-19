// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FightEscrow} from "../src/FightEscrow.sol";
import {FightFixture} from "./FightEscrow.t.sol";

/// The weekly play session: one signature and one permit, then matches start with no wallet prompt.
contract FightEscrowSessionTest is FightFixture {
    address internal relayer = address(0xBEEF);
    uint256 internal constant PK_S1 = 0x5E551;
    uint256 internal constant PK_S2 = 0x5E552;
    address internal s1 = vm.addr(PK_S1);
    address internal s2 = vm.addr(PK_S2);
    uint256 internal constant CAP = 200e6;

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _permit(uint256 pk, uint256 value, uint256 deadline) internal view returns (bytes memory) {
        address owner = vm.addr(pk);
        bytes32 h = keccak256(abi.encode(token.PERMIT_TYPEHASH(), owner, address(escrow), value, token.nonces(owner), deadline));
        return _sign(pk, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), h)));
    }

    function _open(uint256 pk, address key, uint256 cap, uint64 expiry) internal {
        address owner = vm.addr(pk);
        bytes memory sig = _sign(pk, escrow.sessionDigest(owner, key, cap, expiry, escrow.sessionNonce(owner)));
        bytes memory pm = _permit(pk, cap * 7, expiry);
        vm.prank(relayer);
        escrow.openSession(owner, key, cap, expiry, sig, cap * 7, expiry, pm);
    }

    function _terms(uint256 stake, bytes32 salt) internal view returns (FightEscrow.Terms memory t) {
        t = FightEscrow.Terms(p1, p2, k1, k2, stake, uint64(block.timestamp + 1 hours), salt);
    }

    function _start(FightEscrow.Terms memory t) internal returns (uint256) {
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory a = _sign(PK_S1, d);
        bytes memory b = _sign(PK_S2, d);
        vm.prank(relayer);
        return escrow.startWithSessions(t, a, b);
    }

    function setUp() public override {
        super.setUp();
        _open(PK_P1, s1, CAP, uint64(block.timestamp + 7 days));
        _open(PK_P2, s2, CAP, uint64(block.timestamp + 7 days));
    }

    function test_oneSignatureThenMatchesStartWithoutTheWallet() public {
        uint256 before1 = token.balanceOf(p1);
        uint256 id = _start(_terms(STAKE, bytes32("a")));
        assertEq(before1 - token.balanceOf(p1), STAKE);
        assertEq(token.balanceOf(address(escrow)), STAKE * 2);
        FightEscrow.Match memory m = escrow.getMatch(id);
        assertEq(m.p1, p1);
        assertEq(m.p2, p2);
        assertEq(m.key1, k1);
        assertEq(uint256(m.status), uint256(FightEscrow.Status.Active));
    }

    function test_theDailyLimitIsEnforcedOnChain() public {
        _start(_terms(100e6, bytes32("a")));
        _start(_terms(100e6, bytes32("b"))); // 200 in total: exactly the limit
        FightEscrow.Terms memory t = _terms(10e6, bytes32("c"));
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory a = _sign(PK_S1, d);
        bytes memory b = _sign(PK_S2, d);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.startWithSessions(t, a, b);
        vm.warp(block.timestamp + 1 days); // the next UTC day: the limit starts again
        t = _terms(10e6, bytes32("c"));
        _start(t);
    }

    function test_aSessionKeyCannotStartForSomeoneElseOrChangeTerms() public {
        FightEscrow.Terms memory t = _terms(STAKE, bytes32("a"));
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory good1 = _sign(PK_S1, d);
        bytes memory good2 = _sign(PK_S2, d);
        // another stake than the one signed
        FightEscrow.Terms memory t2 = _terms(STAKE + 5e6, bytes32("a"));
        vm.startPrank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.startWithSessions(t2, good1, good2);
        // a key that is not the player's session key
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.startWithSessions(t, _sign(PK_BAD, d), good2);
        // the sides swapped
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.startWithSessions(t, good2, good1);
        vm.stopPrank();
    }

    function test_aStartCanOnlyHappenOnce() public {
        FightEscrow.Terms memory t = _terms(STAKE, bytes32("a"));
        _start(t);
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory a = _sign(PK_S1, d);
        bytes memory b = _sign(PK_S2, d);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.WrongStatus.selector);
        escrow.startWithSessions(t, a, b);
    }

    function test_anExpiredSessionStartsNothing() public {
        vm.warp(block.timestamp + 7 days + 1);
        FightEscrow.Terms memory t = FightEscrow.Terms(p1, p2, k1, k2, STAKE, uint64(block.timestamp + 1 hours), bytes32("a"));
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory a = _sign(PK_S1, d);
        bytes memory b = _sign(PK_S2, d);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.TooLate.selector);
        escrow.startWithSessions(t, a, b);
    }

    function test_endingASessionStopsIt_andAnOldSignatureCannotReopenIt() public {
        uint64 exp = uint64(block.timestamp + 7 days);
        uint256 n = escrow.sessionNonce(p1);
        bytes memory openSig = _sign(PK_P1, escrow.sessionDigest(p1, s1, CAP, exp, n - 1)); // the one used in setUp
        bytes memory endSig = _sign(PK_P1, escrow.endSessionDigest(p1, n));
        vm.prank(relayer);
        escrow.endSession(p1, endSig); // gasless: a stranger submits the player's signature
        (address key,,) = escrow.sessions(p1);
        assertEq(key, address(0));

        FightEscrow.Terms memory t = _terms(STAKE, bytes32("a"));
        bytes32 d = escrow.startSessionDigest(t);
        bytes memory a = _sign(PK_S1, d);
        bytes memory b = _sign(PK_S2, d);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.TooLate.selector);
        escrow.startWithSessions(t, a, b);

        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector); // replaying the old open signature
        escrow.openSession(p1, s1, CAP, exp, openSig, 0, 0, "");
    }

    function test_aSessionCannotBeLongerThanAWeekOrBelowTheMinimumStake() public {
        bytes memory sig = _sign(PK_P1, escrow.sessionDigest(p1, s1, CAP, uint64(block.timestamp + 8 days), escrow.sessionNonce(p1)));
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.openSession(p1, s1, CAP, uint64(block.timestamp + 8 days), sig, 0, 0, "");
        sig = _sign(PK_P1, escrow.sessionDigest(p1, s1, 1e6, uint64(block.timestamp + 1 days), escrow.sessionNonce(p1)));
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.openSession(p1, s1, 1e6, uint64(block.timestamp + 1 days), sig, 0, 0, "");
    }

    function test_openingNeedsEnoughAllowance() public {
        uint64 exp = uint64(block.timestamp + 1 days);
        address who = vm.addr(0x77);
        bytes memory sig = _sign(0x77, escrow.sessionDigest(who, s1, CAP, exp, 0));
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.openSession(who, s1, CAP, exp, sig, 0, 0, ""); // no permit and no allowance
    }

    function test_aStolenSignatureOfAnotherPlayerOpensNothing() public {
        uint64 exp = uint64(block.timestamp + 1 days);
        bytes memory sig = _sign(PK_BAD, escrow.sessionDigest(p1, s1, CAP, exp, escrow.sessionNonce(p1)));
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.openSession(p1, s1, CAP, exp, sig, 0, 0, "");
    }

    function test_aSettledSessionMatchPaysTheWalletNotTheKey() public {
        uint256 id = _start(_terms(STAKE, bytes32("a")));
        FightEscrow.Verdict memory v = FightEscrow.Verdict(3, REC, 0, 0); // void: both stakes back
        bytes32 h = keccak256(abi.encode(escrow.RESULT_TYPEHASH(), id, v.outcome, v.record, v.p1Score, v.p2Score));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", escrow.domainSeparator(), h));
        vm.prank(relayer);
        escrow.settle(id, v, "", "", _sign(PK_REF, digest));
        vm.warp(block.timestamp + WINDOW + 1);
        escrow.finalize(id);
        assertEq(escrow.claimable(p1), STAKE);
        assertEq(escrow.claimable(p2), STAKE);
        assertEq(escrow.claimable(s1), 0);
        assertEq(escrow.claimable(s2), 0);
    }
}
