import assert from "node:assert/strict";
import test from "node:test";
import { checkedHttpUrl,isPublicAddress } from "../src/host/packs/http.ts";
test("network policy rejects private, loopback, mapped and DNS-rebound destinations",async()=>{
 for(const address of ["127.0.0.1","10.0.0.1","172.16.3.4","192.168.2.1","169.254.169.254","100.64.0.1","::1","::ffff:127.0.0.1","fe80::1","fc00::1","2002:7f00:1::"])assert.equal(isPublicAddress(address),false,address);
 assert.equal(isPublicAddress("8.8.8.8"),true);assert.equal(isPublicAddress("2606:4700:4700::1111"),true);
 await assert.rejects(checkedHttpUrl("https://allowed.example/x",["allowed.example"],async()=>[{address:"127.0.0.1",family:4}]),/禁止/);
 await assert.rejects(checkedHttpUrl("https://evil.example/x",["allowed.example"]),/允许列表/);
 await assert.rejects(checkedHttpUrl("https://user:token@allowed.example/x",["allowed.example"]),/凭据/);
 const result=await checkedHttpUrl("https://allowed.example/x",["allowed.example"],async()=>[{address:"8.8.8.8",family:4}]);assert.equal(result.address,"8.8.8.8");
});
