// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. A contract account that re-enters a target when it
// receives ETH. Tests use exec() to act as this contract (register, submit,
// withdraw) and arm() to choose the calldata replayed from receive().
pragma solidity 0.8.30;

contract ReentrantReceiver {
    address public immutable owner;
    address public target;
    bytes public reentryData;
    bool public armed;
    bool private inside;
    uint256 public attempts;
    bool public lastReentryOk;
    bytes public lastReentryReturn;
    uint256 public received;

    event Reentered(bool ok, bytes ret);
    event Received(address from, uint256 amount);

    error NotOwner();
    error CallFailed(bytes ret);

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function arm(address target_, bytes calldata data) external onlyOwner {
        target = target_;
        reentryData = data;
        armed = true;
    }

    function disarm() external onlyOwner {
        armed = false;
    }

    // Call any target as this contract. Reverts bubble up as CallFailed.
    function exec(address to, uint256 value, bytes calldata data) external payable onlyOwner returns (bytes memory) {
        (bool ok, bytes memory ret) = to.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
        return ret;
    }

    // Send this contract's whole ETH balance to `to` (lets tests drain to zero).
    function sweep(address payable to) external onlyOwner {
        (bool ok, bytes memory ret) = to.call{value: address(this).balance}("");
        if (!ok) revert CallFailed(ret);
    }

    receive() external payable {
        received += msg.value;
        emit Received(msg.sender, msg.value);
        if (armed && !inside) {
            inside = true;
            attempts += 1;
            (bool ok, bytes memory ret) = target.call(reentryData);
            lastReentryOk = ok;
            lastReentryReturn = ret;
            emit Reentered(ok, ret);
            inside = false;
        }
    }
}
