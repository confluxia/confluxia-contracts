// SPDX-License-Identifier: MIT
pragma solidity ^0.9.0;

contract BadRecipient {
  fallback() external {
    require(false, "this contract does not accept native currency");
  }
}
