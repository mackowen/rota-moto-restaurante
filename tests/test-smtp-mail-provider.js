'use strict';
const assert=require('node:assert/strict');
const net=require('node:net');
const {createSmtpMailProvider,verifySmtpConnection}=require('../backend/identity/smtp-mail-provider');

async function main(){
 const captured=[],authAttempts=[];
 const server=net.createServer(socket=>{
  socket.setEncoding('utf8');socket.write('220 localhost test-only SMTP\r\n');let buffer='',inData=false,data='';
  socket.on('data',chunk=>{buffer+=chunk;for(;;){if(inData){const end=buffer.indexOf('\r\n.\r\n');if(end<0)return;data+=buffer.slice(0,end);buffer=buffer.slice(end+5);inData=false;captured.push(data);data='';socket.write('250 2.0.0 accepted\r\n');continue}const end=buffer.indexOf('\r\n');if(end<0)return;const line=buffer.slice(0,end);buffer=buffer.slice(end+2);const command=line.split(' ')[0].toUpperCase();if(command==='EHLO'||command==='HELO')socket.write('250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');else if(command==='AUTH')socket.write('235 2.7.0 authenticated\r\n');else if(command==='MAIL'||command==='RCPT')socket.write('250 OK\r\n');else if(command==='DATA'){inData=true;socket.write('354 end with dot\r\n')}else if(command==='RSET')socket.write('250 OK\r\n');else if(command==='QUIT'){socket.write('221 bye\r\n');socket.end()}else socket.write('250 OK\r\n')}});
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
 const provider=createSmtpMailProvider({host:'127.0.0.1',port:server.address().port,secure:false,requireTLS:false,password:'test-only-unused',
  from:'RotaMoto <noreply@example.test>',baseUrl:'https://app.example.test/',resolveAddresses:async()=>['127.0.0.1']});
 const localNotificationProvider=createSmtpMailProvider({host:'127.0.0.1',port:server.address().port,secure:false,requireTLS:false,password:'test-only-unused',
  from:'RotaMoto <noreply@example.test>',resolveAddresses:async()=>['127.0.0.1']});
 const e2eProvider=createSmtpMailProvider({host:'127.0.0.1',port:server.address().port,secure:false,requireTLS:false,password:'test-only-unused',
  from:'RotaMoto <noreply@example.test>',baseUrl:'https://app.example.test/',environmentLabel:'E2E',resolveAddresses:async()=>['127.0.0.1']});
 try{
  assert.equal(await provider.verify(),true);
  await assert.rejects(()=>verifySmtpConnection({host:'127.0.0.1',port:server.address().port,secure:true,
   user:'',password:'synthetic-test-secret'}),/autenticação explícita/u);
  assert.equal(await provider.send({kind:'password_recovery',to:'recipient@example.test',token:'opaque-token-only-in-mail',expiresAt:new Date()}),true);
  assert.equal(await provider.send({kind:'owner_invitation',to:'owner@example.test',token:'invite-token-only-in-mail',expiresAt:new Date()}),true);
  assert.equal(await provider.send({kind:'mfa_recovery',to:'owner@example.test',token:'mfa-recovery-token-only-in-mail',expiresAt:new Date()}),true);
  assert.equal(await provider.send({kind:'account_activated',to:'owner@example.test'}),true);
  await assert.rejects(()=>provider.send({kind:'account_activated',to:'owner@example.test',token:'must-not-be-accepted'}),/Mensagem de identidade inválida/u);
  assert.equal(await localNotificationProvider.send({kind:'account_activated',to:'owner@example.test'}),true,
    'local-only SMTP activation notifications do not require a public invite URL');
  assert.equal(await e2eProvider.send({kind:'owner_invitation',to:'qa@example.test',token:'e2e-token-only-in-mail'}),true);
  assert.match(captured[0],/To: recipient@example\.test/iu);
  assert.match(captured[0],/^Subject: =\?UTF-8\?Q\?/imu);
  assert.match(captured[0].replace(/=\r\n/gu,''),/https:\/\/app\.example\.test\/#action=3Dpassword_recovery&token=3Dopaque-token-only-in-mail/iu);
  assert.match(captured[1],/To: owner@example\.test/iu);
  assert.match(captured[1].replace(/=\r\n/gu,''),/action=3Downer_invitation&token=3Dinvite-token-only-in-mail/iu);
  assert.match(captured[2].replace(/=\r\n/gu,''),/action=3Dmfa_recovery&token=3Dmfa-recovery-token-only-in-mail/iu);
  assert.match(captured[3],/Subject: Conta RotaMoto ativada/iu);
  assert.match(captured[3],/Sua conta RotaMoto foi ativada/u);
  assert.doesNotMatch(captured[3],/token=|action=|codigo de verificacao|senha:/iu,
    'activation confirmation contains no activation token, MFA code or password');
  assert.doesNotMatch(captured[4],/token=|action=|https:\/\//iu,
    'local-only activation notice contains no link or token');
  assert.match(captured[5],/\[E2E\]/u);
  assert.match(captured[5],/AMBIENTE E2E/u);
 }finally{provider.close();localNotificationProvider.close();e2eProvider.close();await new Promise(resolve=>server.close(resolve))}
 console.log('SMTP local test-only transport: verify and password recovery delivery OK');
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
