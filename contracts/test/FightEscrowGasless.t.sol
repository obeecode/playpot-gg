// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FightEscrow} from "../src/FightEscrow.sol";
import {FightFixture} from "./FightEscrow.t.sol";
import {MockWallet} from "./mocks/MockWallet.sol";

/// Staking and cashing out by signature: the players hold no ETH, and a stranger (our relayer) submits everything.
contract FightEscrowGaslessTest is FightFixture {
    address internal relayer = address(0xBEEF);

    function _auth(uint256 pk, uint256 value, bytes32 nonce, uint256 validBefore) internal view returns (FightEscrow.Auth memory a) {
        address from = vm.addr(pk);
        bytes32 structHash = keccak256(
            abi.encode(token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, address(escrow), value, uint256(0), validBefore, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        a = FightEscrow.Auth(0, validBefore, abi.encodePacked(r, s, v));
    }

    function _claimDigest(address account, address to, uint256 amount, uint256 deadline) internal view returns (bytes32) {
        bytes32 h = keccak256(abi.encode(escrow.CLAIM_TYPEHASH(), account, to, amount, escrow.claimNonce(account), deadline));
        return keccak256(abi.encodePacked("\x19\x01", escrow.domainSeparator(), h));
    }

    function _gaslessMatch() internal returns (uint256 id) {
        uint64 exp = uint64(block.timestamp + 1 days);
        id = escrow.nextId();
        FightEscrow.Auth memory a1 = _auth(PK_P1, STAKE, escrow.offerNonce(p1, STAKE, exp, k1), block.timestamp + 1 hours);
        vm.prank(relayer);
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a1);
        FightEscrow.Auth memory a2 = _auth(PK_P2, STAKE, escrow.challengeNonce(id, p2, k2), block.timestamp + 1 hours);
        vm.prank(relayer);
        escrow.challengeWithAuthorization(id, p2, k2, a2);
    }

    function test_playersStakeBySignatureAndStrangerSubmits() public {
        uint256 before1 = token.balanceOf(p1);
        uint256 id = _gaslessMatch();
        assertEq(before1 - token.balanceOf(p1), STAKE);
        FightEscrow.Match memory m = escrow.getMatch(id);
        assertEq(m.p1, p1);
        assertEq(m.p2, p2);
        assertEq(uint256(m.status), uint256(FightEscrow.Status.Active));
        assertEq(token.balanceOf(address(escrow)), STAKE * 2);
    }

    function test_theRelayerCannotChangeWhatASignaturePaysFor() public {
        uint64 exp = uint64(block.timestamp + 1 days);
        FightEscrow.Auth memory a = _auth(PK_P1, STAKE, escrow.offerNonce(p1, STAKE, exp, k1), block.timestamp + 1 hours);
        vm.startPrank(relayer);
        vm.expectRevert(bytes("invalid signature"));
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k2, a); // another session key
        vm.expectRevert(bytes("invalid signature"));
        escrow.createOfferWithAuthorization(p1, STAKE, exp + 1, k1, a); // another expiry
        vm.expectRevert(bytes("invalid signature"));
        escrow.createOfferWithAuthorization(p1, STAKE + 1e6, exp, k1, a); // another stake
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a);
        vm.expectRevert(bytes("authorization is used"));
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a); // no second use
        vm.stopPrank();
    }

    function test_expiredAuthorizationIsRefused() public {
        uint64 exp = uint64(block.timestamp + 1 days);
        FightEscrow.Auth memory a = _auth(PK_P1, STAKE, escrow.offerNonce(p1, STAKE, exp, k1), block.timestamp + 1 hours);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(relayer);
        vm.expectRevert(bytes("authorization is expired"));
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a);
    }

    function test_gaslessPathsKeepTheNormalLimits() public {
        uint64 exp = uint64(block.timestamp + 1 days);
        FightEscrow.Auth memory low = _auth(PK_P1, 1, escrow.offerNonce(p1, 1, exp, k1), block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.createOfferWithAuthorization(p1, 1, exp, k1, low);

        uint256 id = escrow.nextId();
        FightEscrow.Auth memory a = _auth(PK_P1, STAKE, escrow.offerNonce(p1, STAKE, exp, k1), block.timestamp + 1 hours);
        vm.prank(relayer);
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a);
        FightEscrow.Auth memory self = _auth(PK_P1, STAKE, escrow.challengeNonce(id, p1, k2), block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.challengeWithAuthorization(id, p1, k2, self); // cannot challenge your own offer
    }

    function test_claimBySignatureGoesWhereThePlayerSaid() public {
        uint256 id = _gaslessMatch();
        _propose(id, 1);
        vm.warp(block.timestamp + WINDOW + 1);
        escrow.finalize(id);
        uint256 owed = escrow.claimable(p1);
        assertGt(owed, 0);
        address dest = address(0xDE57);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sig(PK_P1, _claimDigest(p1, dest, owed, deadline));

        vm.startPrank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.claimWithSignature(p1, relayer, owed, deadline, sig); // cannot be redirected
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.claimWithSignature(p1, dest, owed - 1, deadline, sig); // nor changed in amount
        escrow.claimWithSignature(p1, dest, owed, deadline, sig);
        assertEq(token.balanceOf(dest), owed);
        assertEq(escrow.claimable(p1), 0);
        assertEq(escrow.claimNonce(p1), 1);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.claimWithSignature(p1, dest, owed, deadline, sig); // spent
        vm.stopPrank();
    }

    function test_expiredClaimSignatureIsRefused() public {
        uint256 id = _gaslessMatch();
        _propose(id, 1);
        vm.warp(block.timestamp + WINDOW + 1);
        escrow.finalize(id);
        uint256 owed = escrow.claimable(p1);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sig(PK_P1, _claimDigest(p1, address(0xDE57), owed, deadline));
        vm.warp(deadline + 1);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.TooLate.selector);
        escrow.claimWithSignature(p1, address(0xDE57), owed, deadline, sig);
    }

    function test_smartContractWalletsClaimThroughErc1271() public {
        MockWallet w = new MockWallet(p1);
        token.mint(address(w), 1_000e6);
        w.approveToken(address(token), address(escrow), type(uint256).max);
        uint256 id = escrow.nextId();
        vm.prank(p2);
        escrow.createOffer(STAKE, uint64(block.timestamp + 1 days), k2);
        w.exec(address(escrow), abi.encodeCall(escrow.challenge, (id, k1)));
        _propose(id, 2); // the challenger, the wallet, wins
        vm.warp(block.timestamp + WINDOW + 1);
        escrow.finalize(id);
        uint256 owed = escrow.claimable(address(w));
        address dest = address(0xDE57);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory wrong = _sig(PK_P2, _claimDigest(address(w), dest, owed, deadline));
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.claimWithSignature(address(w), dest, owed, deadline, wrong);
        escrow.claimWithSignature(address(w), dest, owed, deadline, _sig(PK_P1, _claimDigest(address(w), dest, owed, deadline)));
        assertEq(token.balanceOf(dest), owed);
    }

    function test_claimForPaysOnlyTheAccountItself() public {
        uint256 id = _gaslessMatch();
        _propose(id, 1);
        vm.warp(block.timestamp + WINDOW + 1);
        escrow.finalize(id);
        uint256 owed = escrow.claimable(p1);
        uint256 before = token.balanceOf(p1);
        vm.prank(relayer);
        escrow.claimFor(p1);
        assertEq(token.balanceOf(p1) - before, owed);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.claimFor(p1);
    }

    function _typed(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash));
    }

    function test_signedCancelReturnsTheStakeOnlyForTheCreator() public {
        uint256 id = escrow.nextId();
        uint64 exp = uint64(block.timestamp + 1 days);
        FightEscrow.Auth memory a = _auth(PK_P1, STAKE, escrow.offerNonce(p1, STAKE, exp, k1), block.timestamp + 1 hours);
        vm.prank(relayer);
        escrow.createOfferWithAuthorization(p1, STAKE, exp, k1, a);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 h = keccak256(abi.encode(escrow.CANCEL_TYPEHASH(), id, deadline));
        bytes memory wrong = _sig(PK_P2, _typed(h));
        bytes memory good = _sig(PK_P1, _typed(h));
        vm.startPrank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.cancelOfferWithSignature(id, deadline, wrong);
        escrow.cancelOfferWithSignature(id, deadline, good);
        vm.stopPrank();
        assertEq(escrow.claimable(p1), STAKE);
    }

    function test_signedConcedeOnlyByThePlayer() public {
        uint256 id = _gaslessMatch();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 h = keccak256(abi.encode(escrow.CONCEDE_TYPEHASH(), id, p1, deadline));
        bytes memory byP2 = _sig(PK_P2, _typed(h));
        vm.startPrank(relayer);
        vm.expectRevert(FightEscrow.BadSignature.selector);
        escrow.concedeWithSignature(id, p1, deadline, byP2);
        escrow.concedeWithSignature(id, p1, deadline, _sig(PK_P1, _typed(h)));
        vm.stopPrank();
        assertGt(escrow.claimable(p2), 0);
    }

    function test_gaslessDisputePaysTheBondBySignature() public {
        uint256 id = _gaslessMatch();
        _propose(id, 1);
        FightEscrow.Auth memory a = _auth(PK_P2, BOND, escrow.disputeNonce(id, p2), block.timestamp + 1 hours);
        uint256 before = token.balanceOf(p2);
        vm.startPrank(relayer);
        vm.expectRevert(bytes("invalid signature"));
        escrow.disputeWithAuthorization(id, p1, a); // p2's bond cannot dispute in p1's name
        escrow.disputeWithAuthorization(id, p2, a);
        vm.stopPrank();
        assertEq(before - token.balanceOf(p2), BOND);
        assertEq(uint256(escrow.getMatch(id).status), uint256(FightEscrow.Status.Disputed));
    }

    // ---- start with two signatures: nothing locks until both press Start ----

    function _terms(uint256 validBefore, uint256 stake) internal view returns (FightEscrow.Terms memory t) {
        t = FightEscrow.Terms(p1, p2, k1, k2, stake, uint64(validBefore), keccak256("salt"), 0);
    }

    function test_startTakesBothStakesInOneCallAndOnlyForTheSignedTerms() public {
        FightEscrow.Terms memory t = _terms(block.timestamp + 5 minutes, STAKE);
        bytes32 n = escrow.startNonce(t);
        FightEscrow.Auth memory a1 = _auth(PK_P1, STAKE, n, t.validBefore);
        FightEscrow.Auth memory a2 = _auth(PK_P2, STAKE, n, t.validBefore);
        uint256 id = escrow.nextId();
        uint256 b1 = token.balanceOf(p1);
        assertEq(token.balanceOf(address(escrow)), 0);

        // a changed term breaks both signatures; the same payment twice is not two players
        FightEscrow.Terms memory other = _terms(block.timestamp + 5 minutes, STAKE);
        other.challengerKey = address(0xCAFE);
        vm.startPrank(relayer);
        vm.expectRevert(bytes("invalid signature"));
        escrow.startWithAuthorizations(other, a1, a2);
        vm.expectRevert(bytes("invalid signature"));
        escrow.startWithAuthorizations(t, a1, a1);
        assertEq(token.balanceOf(p1), b1); // nothing moved

        assertEq(escrow.startWithAuthorizations(t, a1, a2), id);
        vm.expectRevert(bytes("authorization is used"));
        escrow.startWithAuthorizations(t, a1, a2);
        vm.stopPrank();

        FightEscrow.Match memory m = escrow.getMatch(id);
        assertEq(m.p1, p1);
        assertEq(m.p2, p2);
        assertEq(m.key1, k1);
        assertEq(m.key2, k2);
        assertEq(uint256(m.status), uint256(FightEscrow.Status.Active));
        assertEq(token.balanceOf(address(escrow)), STAKE * 2);
        assertEq(b1 - token.balanceOf(p1), STAKE);
    }

    function test_startKeepsTheLimitsAndRefusesLateOrMismatchedRequests() public {
        FightEscrow.Terms memory t = _terms(block.timestamp + 5 minutes, STAKE);
        bytes32 n = escrow.startNonce(t);
        FightEscrow.Auth memory a1 = _auth(PK_P1, STAKE, n, t.validBefore);
        FightEscrow.Auth memory a2 = _auth(PK_P2, STAKE, n, t.validBefore);

        FightEscrow.Terms memory same = _terms(block.timestamp + 5 minutes, STAKE);
        same.challenger = p1;
        vm.startPrank(relayer);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.startWithAuthorizations(same, a1, a2);
        FightEscrow.Terms memory keys = _terms(block.timestamp + 5 minutes, STAKE);
        keys.challengerKey = k1;
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.startWithAuthorizations(keys, a1, a2);
        FightEscrow.Terms memory low = _terms(block.timestamp + 5 minutes, 1);
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.startWithAuthorizations(low, a1, a2);
        FightEscrow.Auth memory skewed = _auth(PK_P1, STAKE, n, t.validBefore);
        skewed.validBefore = t.validBefore + 1;
        vm.expectRevert(FightEscrow.BadParam.selector);
        escrow.startWithAuthorizations(t, skewed, a2);
        vm.stopPrank();

        vm.prank(address(this));
        escrow.setPaused(true);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.PausedErr.selector);
        escrow.startWithAuthorizations(t, a1, a2);
        escrow.setPaused(false);

        vm.warp(t.validBefore + 1);
        vm.prank(relayer);
        vm.expectRevert(FightEscrow.TooLate.selector);
        escrow.startWithAuthorizations(t, a1, a2);
    }
}
