// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract RelayPrecompiles {
  uint256 public custody;
  uint256 public haircut;
  uint256 public extra;
  function setExtra(uint256 amount) external { extra = amount; }
  bool public fail;
  bool public skipReturn;
  bytes32 public destination;
  uint256 public spot;
  uint256 public moving;
  uint256 public sale;

  function setCustody(uint256 amount) external { custody = amount; }
  function configure(uint256 fee, bool reject, bool skip) external {
    haircut = fee;
    fail = reject;
    skipReturn = skip;
  }
  function prices(uint256 spot_, uint256 moving_, uint256 sale_) external {
    spot = spot_;
    moving = moving_;
    sale = sale_;
  }

  function addressMapping(address who) external pure returns (bytes32) {
    return bytes32(uint256(uint160(who)));
  }
  function getStake(bytes32 hotkey, bytes32, uint256 netuid) external view returns (uint256) {
    require(netuid == 727 && hotkey == bytes32(uint256(727)));
    return custody;
  }
  function transferStakeFrom(address, address target, bytes32 hotkey, uint256 from, uint256 to, uint256 amount) external {
    require(!fail && from == 727 && to == 727 && msg.sender == target && hotkey == bytes32(uint256(727)));
    custody += amount - haircut + extra;
  }
  function transferStake(bytes32 who, bytes32 hotkey, uint256 from, uint256 to, uint256 amount) external {
    require(!fail && from == 727 && to == 727 && hotkey == bytes32(uint256(727)));
    destination = who;
    if (!skipReturn) custody -= amount;
  }
  function getAlphaPrice(uint16 id) external view returns (uint256) {
    require(id == 727);
    return spot;
  }
  function getMovingAlphaPrice(uint16 id) external view returns (uint256) {
    require(id == 727);
    return moving;
  }
  function simSwapAlphaForTao(uint16 id, uint64) external view returns (uint256) {
    require(id == 727);
    return sale;
  }
}
