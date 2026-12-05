// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Test stand-in for WHYPE (WETH9 behaviour) on the local chain.
contract WHYPE9 {
    string public name = "Wrapped HYPE";
    string public symbol = "WHYPE";
    uint8 public decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    receive() external payable { deposit(); }
    function deposit() public payable { balanceOf[msg.sender] += msg.value; emit Transfer(address(0), msg.sender, msg.value); }
    function withdraw(uint256 v) external {
        balanceOf[msg.sender] -= v;
        (bool ok,) = msg.sender.call{value: v}("");
        require(ok);
        emit Transfer(msg.sender, address(0), v);
    }
    function totalSupply() external view returns (uint256) { return address(this).balance; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; emit Approval(msg.sender, s, v); return true; }
    function transfer(address to, uint256 v) external returns (bool) { return transferFrom(msg.sender, to, v); }
    function transferFrom(address f, address to, uint256 v) public returns (bool) {
        if (f != msg.sender && allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        emit Transfer(f, to, v);
        return true;
    }
}
