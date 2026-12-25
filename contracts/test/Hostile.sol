// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
import "../src/PocagiTabs.sol";

/// Test token: takes a 10% fee, or calls back into the contract while paying out.
contract Hostile {
    mapping(address => uint256) public balanceOf;
    bool public fee;
    PocagiTabs public target;
    bool public reentered;
    function set(bool fee_, PocagiTabs target_) external { fee = fee_; target = target_; }
    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function transferFrom(address f, address t, uint256 v) external { balanceOf[f] -= v; balanceOf[t] += fee ? v * 9 / 10 : v; }
    function transfer(address t, uint256 v) external {
        balanceOf[msg.sender] -= v; balanceOf[t] += v;
        if (address(target) != address(0)) { try target.withdraw(1) { reentered = true; } catch {} }
    }
    function depositHere(PocagiTabs t, uint256 v) external { balanceOf[address(this)] += v; t.deposit(v, address(0), 0); }
    function withdrawHere(PocagiTabs t, uint256 v) external { t.withdraw(v); }
}
