// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function balanceOf(address who) external view returns (uint256);
}

/// Running tabs between a buyer and a provider of peer inference.
/// The buyer deposits once; a browser key signs tab vouchers and rising totals; the provider claims.
/// No owner, no fee, no upgrade. TEST NETWORKS ONLY: not audited.
contract PocagiTabs {
    struct Session { address key; uint64 expiry; }
    struct Tab { address signer; uint64 expiry; bool closed; uint128 max; uint128 paid; }

    uint64 public constant CLAIM_WINDOW = 3 days;
    uint64 public constant MAX_TAB_LIFE = 30 days;
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 private constant DOMAIN_TYPE =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant VOUCHER_TYPE =
        keccak256("TabVoucher(address buyer,address provider,uint256 tabId,uint256 max,uint256 expiry)");
    bytes32 public constant TOTAL_TYPE = keccak256("TabTotal(bytes32 tab,uint256 total)");

    IERC20 public immutable token;
    /// Deposited and not locked in a tab.
    mapping(address => uint256) public free;
    mapping(address => Session) public sessions;
    mapping(bytes32 => Tab) public tabs;
    uint256 private _entered = 1;

    event Deposited(address indexed buyer, uint256 amount);
    event Withdrawn(address indexed buyer, uint256 amount);
    event SessionSet(address indexed buyer, address key, uint64 expiry);
    event TabOpened(bytes32 indexed tab, address indexed buyer, address indexed provider, uint256 max, uint64 expiry);
    event Claimed(bytes32 indexed tab, address indexed provider, uint256 amount, uint256 total);
    event TabClosed(bytes32 indexed tab, uint256 refunded);

    error Amount();
    error BadSignature();
    error BadSession();
    error BadExpiry();
    error TabExists();
    error NoTab();
    error NotAllowed();
    error TooEarly();
    error TooLate();
    error TransferFailed();
    error Reentered();

    modifier guarded() {
        if (_entered != 1) revert Reentered();
        _entered = 2;
        _;
        _entered = 1;
    }

    constructor(IERC20 token_) {
        if (address(token_).code.length == 0) revert NotAllowed();
        token = token_;
    }

    // ------------------------------------------------------------- buyer

    /// Deposit and, if `key` is set, let that browser key open tabs until `expiry`.
    function deposit(uint256 amount, address key, uint64 expiry) external guarded {
        if (amount == 0) revert Amount();
        uint256 before = token.balanceOf(address(this));
        _token(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amount));
        // Credit what arrived, so a token that takes a fee cannot leave the pot short.
        uint256 got = token.balanceOf(address(this)) - before;
        free[msg.sender] += got;
        emit Deposited(msg.sender, got);
        if (key != address(0)) _setSession(key, expiry);
    }

    /// Replace the browser key; `address(0)` revokes it. Tabs already open keep their key.
    function setSession(address key, uint64 expiry) external { _setSession(key, expiry); }

    function _setSession(address key, uint64 expiry) private {
        sessions[msg.sender] = Session(key, expiry);
        emit SessionSet(msg.sender, key, expiry);
    }

    function withdraw(uint256 amount) external guarded {
        if (amount == 0 || amount > free[msg.sender]) revert Amount();
        free[msg.sender] -= amount;
        _token(abi.encodeWithSignature("transfer(address,uint256)", msg.sender, amount));
        emit Withdrawn(msg.sender, amount);
    }

    /// After the claim window, return what the provider never claimed to the buyer's free balance.
    function reclaim(address provider, uint256 tabId) external {
        bytes32 id = tabKey(msg.sender, provider, tabId);
        Tab storage t = _live(id);
        if (block.timestamp <= uint256(t.expiry) + CLAIM_WINDOW) revert TooEarly();
        _close(id, t, msg.sender);
    }

    // ---------------------------------------------------------- provider

    /// Lock the buyer's funds for this provider. Anyone holding the signed voucher may send it.
    function openTab(address buyer, address provider, uint256 tabId, uint256 max, uint64 expiry, bytes calldata sig)
        external returns (bytes32 id)
    {
        Session memory s = sessions[buyer];
        if (s.key == address(0) || block.timestamp >= s.expiry) revert BadSession();
        if (provider == address(0) || provider == buyer) revert NotAllowed();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_TAB_LIFE) revert BadExpiry();
        if (max == 0 || max > type(uint128).max || max > free[buyer]) revert Amount();
        id = tabKey(buyer, provider, tabId);
        if (tabs[id].signer != address(0)) revert TabExists();
        bytes32 h = keccak256(abi.encode(VOUCHER_TYPE, buyer, provider, tabId, max, uint256(expiry)));
        if (_recover(h, sig) != s.key) revert BadSignature();
        free[buyer] -= max;
        tabs[id] = Tab(s.key, expiry, false, uint128(max), 0);
        emit TabOpened(id, buyer, provider, max, expiry);
    }

    /// Pay the caller up to `total` on its tab. `close` also returns the rest to the buyer.
    function claim(address buyer, uint256 tabId, uint256 total, bytes calldata sig, bool close) external guarded {
        bytes32 id = tabKey(buyer, msg.sender, tabId);
        Tab storage t = _live(id);
        if (block.timestamp > uint256(t.expiry) + CLAIM_WINDOW) revert TooLate();
        if (total <= t.paid || total > t.max) revert Amount();
        if (_recover(keccak256(abi.encode(TOTAL_TYPE, id, total)), sig) != t.signer) revert BadSignature();
        uint256 due = total - t.paid;
        t.paid = uint128(total);
        if (close) _close(id, t, buyer);
        _token(abi.encodeWithSignature("transfer(address,uint256)", msg.sender, due));
        emit Claimed(id, msg.sender, due, total);
    }

    // ------------------------------------------------------------- views

    function tabKey(address buyer, address provider, uint256 tabId) public pure returns (bytes32) {
        return keccak256(abi.encode(buyer, provider, tabId));
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPE, keccak256("PocagiTabs"), keccak256("1"), block.chainid, address(this)));
    }

    // ---------------------------------------------------------- internal

    function _live(bytes32 id) private view returns (Tab storage t) {
        t = tabs[id];
        if (t.signer == address(0) || t.closed) revert NoTab();
    }

    function _close(bytes32 id, Tab storage t, address buyer) private {
        uint256 rest = t.max - t.paid;
        t.closed = true;
        free[buyer] += rest;
        emit TabClosed(id, rest);
    }

    function _recover(bytes32 structHash, bytes calldata sig) private view returns (address a) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        // Low s only, so one agreement has one signature.
        if (uint256(s) > HALF_N) revert BadSignature();
        a = ecrecover(keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash)), uint8(sig[64]), r, s);
        if (a == address(0)) revert BadSignature();
    }

    /// Works with tokens that return nothing as well as those that return a bool.
    function _token(bytes memory data) private {
        (bool ok, bytes memory out) = address(token).call(data);
        if (!ok || (out.length != 0 && !abi.decode(out, (bool)))) revert TransferFailed();
    }
}
