// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MaliciousToken
 * @dev Test-only ERC20 that attempts a reentrancy attack inside transfer().
 *      Used to verify that AndreEdgeInference's ReentrancyGuard actually fires.
 *      NEVER deploy on mainnet.
 */
interface ISettleable {
    function settleJob(uint256 jobId) external;
}

contract MaliciousToken {
    string  public name     = "Malicious Token";
    string  public symbol   = "MAL";
    uint8   public decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256)                     public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public attackTarget;
    uint256 public attackJobId;
    bool    public armed;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    /// @notice Mint tokens to an address (test setup).
    function mint(address to, uint256 amount) external {
        totalSupply    += amount;
        balanceOf[to]  += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @notice Arm the re-entrancy attack: next transfer() will call settleJob(jobId) on target.
    function arm(address target, uint256 jobId) external {
        attackTarget = target;
        attackJobId  = jobId;
        armed        = true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from]             >= amount, "MT: insufficient balance");
        require(allowance[from][msg.sender] >= amount, "MT: insufficient allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from]             -= amount;
        balanceOf[to]               += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    /// @dev Re-enters AndreEdgeInference.settleJob() if armed.
    ///      The reentrancy guard should revert the inner call, which propagates up
    ///      and causes the outer settleJob transaction to revert entirely.
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "MT: insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to]         += amount;
        emit Transfer(msg.sender, to, amount);

        if (armed) {
            armed = false; // disarm to prevent infinite recursion
            ISettleable(attackTarget).settleJob(attackJobId);
        }

        return true;
    }
}
