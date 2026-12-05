// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IReceiver { function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4); }

contract MockToken is ERC20 {
    constructor() ERC20("Mock", "MOCK") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// Test stand-in for the pad, LatchLocks, LatchLend, LatchHub and LatchAlliances surfaces the vault calls.
/// Records the last call so tests can see exactly what the vault sent.
contract MockLatch {
    mapping(address => uint256) public owedNative;
    mapping(address => mapping(address => uint256)) public owedToken;
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public seller;
    mapping(address => uint256) public credit;
    uint256 public nextId = 1;
    bytes4 public lastSig;
    address public lastSender;
    bytes public lastData;
    uint256 public lastValue;

    function _rec() private { lastSig = msg.sig; lastSender = msg.sender; lastData = msg.data; lastValue = msg.value; }

    // pad
    function owe(address who) external payable { owedNative[who] += msg.value; }
    function oweToken(address who, address token, uint256 amt) external { owedToken[who][token] += amt; }
    function claimCreatorFees(address quote, address to) external {
        _rec();
        if (quote == address(0)) {
            uint256 a = owedNative[msg.sender];
            require(a > 0, "nothing");
            owedNative[msg.sender] = 0;
            (bool ok,) = to.call{value: a}("");
            require(ok, "pay");
        } else {
            uint256 a = owedToken[msg.sender][quote];
            require(a > 0, "nothing");
            owedToken[msg.sender][quote] = 0;
            IERC20(quote).transfer(to, a);
        }
    }

    // locks
    function mintLock(address to) external returns (uint256 id) { id = nextId++; ownerOf[id] = to; }
    function setListed(uint256 id, address s) external { seller[id] = s; }
    function listings(uint256 id) external view returns (address, uint128, uint128, uint64, uint64) { return (seller[id], 0, 0, 0, 0); }
    function claim(uint256 id, address to) external payable returns (uint256) {
        _rec();
        require(ownerOf[id] == msg.sender, "not owner");
        seller[id] = address(0);
        if (msg.value > 0) { (bool ok,) = to.call{value: msg.value}(""); require(ok); }
        return msg.value;
    }
    function giveCredit(address who) external payable { credit[who] += msg.value; }
    function withdrawCredit(address to) external {
        _rec();
        uint256 a = credit[msg.sender]; credit[msg.sender] = 0;
        (bool ok,) = to.call{value: a}(""); require(ok);
    }
    function unlist(uint256 id) external { _rec(); require(seller[id] == msg.sender, "not seller"); seller[id] = address(0); }
    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from && msg.sender == from, "nft");
        ownerOf[id] = to;
    }
    function lock(address token, uint256 amount, uint256) external returns (uint256 id) {
        _rec();
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        id = nextId++;
        ownerOf[id] = msg.sender;
        require(IReceiver(msg.sender).onERC721Received(address(this), address(0), id, "") == IReceiver.onERC721Received.selector, "receiver");
    }
    function list(uint256 id, uint256, uint256, uint64) external { _rec(); require(ownerOf[id] == msg.sender); seller[id] = msg.sender; }

    // lend
    function deposit(address) external payable returns (uint256) { _rec(); return msg.value; }

    function withdraw(address, uint256, uint256, address) external returns (uint256) { _rec(); return 1; }

    // alliances
    function propose(address[] calldata, uint16) external returns (uint256) { _rec(); return 7; }

    // everything else the vault calls (withdraw, borrow, hub moves, steward, sign, cancel, leave, launch)
    fallback() external payable { _rec(); }
    receive() external payable {}
}

/// Receives HYPE only with plenty of gas, to show EXIT and SEND_HYPE forward all gas.
contract GasHungry { uint256 public n; receive() external payable { for (uint256 i; i < 10; ++i) n += 1; } }
