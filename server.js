/*
 * RotaMoto local API: identity, domain sync and administrative read surfaces.
 *
 * Node 24.7+. This service is intentionally separate from the local-first browser app.
 */
const http=require('node:http');
const crypto=require('node:crypto');
const path=require('node:path');
const {URL}=require('node:url');
const {createPool}=require('./backend/postgres/connection');
const fs=require('node:fs');
const {createIdentityService}=require('./backend/identity/service');
const {createNativeMfaProvider}=require('./backend/identity/native-mfa-provider');
const {createSmtpMailProvider}=require('./backend/identity/smtp-mail-provider');
const {createSmtpConfigurationService}=require('./backend/identity/smtp-configuration');
const {isLocalOnlyBootstrapRequest}=require('./backend/identity/local-only-bootstrap');
const {createIdentityHttpHandler}=require('./backend/identity/http');
const {createSyncService}=require('./backend/domain/sync-service');
const {createMediaStorage}=require('./backend/domain/media-storage');
const {createFilesystemObjectStore}=require('./backend/domain/filesystem-object-store');
const {createProofMediaHttpHandler}=require('./backend/domain/proof-media-http');
const {createSyncHttpHandler}=require('./backend/domain/sync-http');
const {createDomainQueryRepository}=require('./backend/domain/query-repository');
const {createDomainQueryService}=require('./backend/domain/query-service');
const {createDomainQueryHttpHandler}=require('./backend/domain/query-http');
const {createDeliveryQrService}=require('./backend/domain/delivery-qr');
const {createDeliveryQrHttpHandler}=require('./backend/domain/delivery-qr-http');
const {createLogisticsService}=require('./backend/logistics/service');
const {createRouteDistanceProvider}=require('./backend/logistics/route-distance-provider');
const {createLogisticsHttpHandler}=require('./backend/logistics/http');
const {createDriverAvailabilityService}=require('./backend/logistics/driver-availability');
const {createDriverAvailabilityHttpHandler}=require('./backend/logistics/driver-availability-http');
const {createRestaurantDriverQueueService}=require('./backend/logistics/restaurant-driver-queue');
const {createRestaurantDriverQueueHttpHandler}=require('./backend/logistics/restaurant-driver-queue-http');
const {createTerritorialAnalyticsService}=require('./backend/analytics/territorial-service');
const {createTerritorialAnalyticsHttpHandler}=require('./backend/analytics/territorial-http');
const {createAdminRepository}=require('./backend/admin/repository');
const {createAdminService}=require('./backend/admin/service');
const {createAdminHttpHandler}=require('./backend/admin/http');
const {createPlatformAdminHttpHandler}=require('./backend/admin/platform-http');
const {createBackupAdminHttpHandler}=require('./backend/admin/backup-http');
const {createBackupDestinationStore}=require('./backend/runtime/backup-destination-store');
const {createBackupAdminAuditLogger}=require('./backend/runtime/backup-admin-audit');
const {createBackupControlStore}=require('./backend/runtime/backup-control');
const {backupWebProcessAllowed,parseGid}=require('./backend/runtime/backup-process-guard');
const {PROVIDERS}=require('./backend/integrations/registry');
const {loadRuntimeConfig,hostAllowed,resolveClientAddress}=require('./backend/runtime/config');
const {loadSecretProvider,loadLocalSecretProvider}=require('./backend/runtime/secret-provider');
const {appendOperatorAudit}=require('./backend/runtime/operator-audit');
const {resolveE2eSmtpPolicy}=require('./backend/identity/e2e-smtp-policy');
const {resolveE2eSecretStore}=require('./backend/runtime/e2e-secret-store-config');
const {gracefulShutdown}=require('./backend/runtime/lifecycle');
const {createRuntimeMetrics,sanitizeLogPath}=require('./backend/runtime/metrics');
const {createQueueMetrics}=require('./backend/runtime/queue-metrics');
const {createQueueMetricsHttpHandler}=require('./backend/runtime/queue-metrics-http');
const {createMarketplaceAccountResolver}=require('./backend/integrations/marketplace-account-resolver');
const {createMarketplaceHttpHandler}=require('./backend/integrations/marketplace-http');
const {createIfoodAdapter}=require('./backend/logistics/providers/ifood');
const {createKeetaAdapter}=require('./backend/integrations/keeta-adapter');
const {create99FoodAdapter}=require('./backend/integrations/99food-protocol');
const {create99FoodRateLimiter}=require('./backend/integrations/99food-rate-limiter');
const {createMarketplaceAccountWriter}=require('./backend/integrations/marketplace-account-writer');
const {createMarketplaceAccountService,validPublicUrl}=require('./backend/integrations/marketplace-account-service');
const {createMarketplaceAdminHandler,createMarketplaceUnavailableHandler}=require('./backend/integrations/marketplace-admin-http');
const {createMarketplaceRuntime}=require('./backend/integrations/marketplace-runtime');
const {createFinanceService}=require('./backend/finance/service');
const {createFinanceHttpHandler}=require('./backend/finance/http');

function bootstrapFailure(error){
  if(require.main===module){process.stderr.write(`${JSON.stringify({event:'http.bootstrap_failed',code:/^ROTAMOTO_CONFIG_/u.test(error?.code||'')?error.code:'STARTUP_CONFIGURATION_INVALID'})}\n`);process.exit(1)}
  throw error;
}
let CONFIG;
try{CONFIG=loadRuntimeConfig()}catch(error){bootstrapFailure(error)}
const PORT=CONFIG.port;
const HOST=CONFIG.host;
const ALLOWED_ORIGINS=CONFIG.allowedOrigins;
const databaseUrl=new URL(CONFIG.databaseUrl);
let secretProvider=null,databaseTlsCa=null;
try{
  if(CONFIG.production){secretProvider=CONFIG.secretProviderModule?loadSecretProvider(CONFIG.secretProviderModule):loadLocalSecretProvider({directory:CONFIG.secretStoreDirectory,masterKeyFile:CONFIG.secretMasterKeyFile});databaseTlsCa=fs.readFileSync(CONFIG.databaseTlsCaFile,'utf8')}
  else if(CONFIG.databaseName==='rotamoto'&&CONFIG.databaseUser==='rotamoto_app'&&CONFIG.secretStoreDirectory&&CONFIG.secretMasterKeyFile){
    secretProvider=loadLocalSecretProvider({directory:CONFIG.secretStoreDirectory,masterKeyFile:CONFIG.secretMasterKeyFile});
  } else {
    const e2eSecretStore=resolveE2eSecretStore(process.env);
    if(e2eSecretStore)secretProvider=loadLocalSecretProvider(e2eSecretStore);
  }
}catch(error){bootstrapFailure(error)}
function runtimeDatabaseConnectionString(value=CONFIG.databaseUrl){
  const parsed=new URL(value);
  const databasePath=CONFIG.nodeEnv==='test'?'/rotamoto_e2e':'/rotamoto';
  const expectedLogin=CONFIG.nodeEnv==='test'?CONFIG.databaseSessionUser:'rotamoto_app';
  if(!['postgres:','postgresql:'].includes(parsed.protocol)||decodeURIComponent(parsed.username)!==expectedLogin||parsed.password||parsed.pathname!==databasePath||
    CONFIG.nodeEnv==='test'&&!['127.0.0.1','localhost','::1','[::1]'].includes(parsed.hostname))
    throw new Error(CONFIG.nodeEnv==='test'
      ?'E2E_RUNTIME_DATABASE_URL deve apontar para a role E2E configurada local em rotamoto_e2e.'
      :'DATABASE_URL deve apontar sem senha para rotamoto_app no banco rotamoto.');
  return value;
}
const identityPool=createPool({connectionString:runtimeDatabaseConnectionString(),...(CONFIG.databaseSessionOptions?{options:CONFIG.databaseSessionOptions}:{}),...(CONFIG.production&&secretProvider?{password:async()=>{const provider=await secretProvider;return provider.getDatabasePassword({host:databaseUrl.hostname,port:Number(databaseUrl.port||5432),database:'rotamoto',user:'rotamoto_app'})}}:{}),...(databaseTlsCa?{ssl:{ca:databaseTlsCa,rejectUnauthorized:true}}:{}),max:5,allowExitOnIdle:true,connectionTimeoutMillis:1500,application_name:'rotamoto-http-runtime',statement_timeout:5000,idleTimeoutMillis:10000});
let marketplaceResolverPool=null;
const marketplaceResolverUrl=process.env.ROTAMOTO_PROVIDER_RESOLVER_DATABASE_URL;
const marketplaceResolverPasswordRef=process.env.ROTAMOTO_PROVIDER_RESOLVER_PASSWORD_REF;
if(Boolean(marketplaceResolverUrl)!==Boolean(marketplaceResolverPasswordRef))bootstrapFailure(new Error('Marketplace resolver requires dedicated URL and password reference.'));
if(marketplaceResolverUrl){
  try{
    const parsed=new URL(marketplaceResolverUrl);
    if(!['postgres:','postgresql:'].includes(parsed.protocol)||decodeURIComponent(parsed.username)!=='rotamoto_provider_resolver'||parsed.password||parsed.pathname!=='/rotamoto'||parsed.hash||
      [...parsed.searchParams.keys()].some(key=>key!=='sslmode')||CONFIG.production&&(parsed.searchParams.get('sslmode')!=='verify-full'||['127.0.0.1','::1','localhost'].includes(parsed.hostname))||
      !CONFIG.production&&parsed.searchParams.has('sslmode'))throw new Error('Marketplace resolver URL is invalid.');
    marketplaceResolverPool=createPool({connectionString:marketplaceResolverUrl,password:async()=>{if(!secretProvider)throw new Error('Secret provider required.');return(await secretProvider).get(marketplaceResolverPasswordRef,{name:'database/provider-resolver',scope:'installation'});},
      ...(databaseTlsCa?{ssl:{ca:databaseTlsCa,rejectUnauthorized:true}}:{}),max:3,connectionTimeoutMillis:3000,application_name:'rotamoto-marketplace-resolver',statement_timeout:5000,idleTimeoutMillis:10000});
  }catch(error){bootstrapFailure(error);}
}
let marketplaceHttpPromise=null;
async function getMarketplaceHttp(){
  if(!marketplaceResolverPool||!secretProvider)return null;
  if(!marketplaceHttpPromise)marketplaceHttpPromise=(async()=>{
    const secrets=await secretProvider;
    const accounts=createMarketplaceAccountResolver({privilegedPool:marketplaceResolverPool,secretProvider:secrets});
    const writer=createMarketplaceAccountWriter({privilegedPool:marketplaceResolverPool,secretProvider:secrets});
    const ifood=createIfoodAdapter({credentialResolver:async companyId=>accounts.credentials('ifood',companyId),persistToken:record=>writer.persistTokens(record)});
    const keeta=createKeetaAdapter({credentialResolver:async companyId=>accounts.credentials('keeta',companyId)});
    const food99=create99FoodAdapter({rateLimit:create99FoodRateLimiter({pool:identityPool})});
    const applicationCredentials=async provider=>{
      if(provider==='99food'){
        const appId=process.env.ROTAMOTO_99FOOD_APP_ID,secretRef=process.env.ROTAMOTO_99FOOD_APP_SECRET_REF;
        if(!appId||!secretRef)throw Object.assign(new Error('Provider application credentials are not configured.'),{code:'PROVIDER_CREDENTIALS_NOT_CONFIGURED',status:503});
        const appSecret=await secrets.get(secretRef,{name:'marketplace/99food/app-secret',scope:'installation'});
        return {appId,appSecret};
      }
      const key=provider==='ifood'?'IFOOD':'KEETA';
      const clientId=process.env[`ROTAMOTO_${key}_CLIENT_ID`],secretRef=process.env[`ROTAMOTO_${key}_CLIENT_SECRET_REF`];
      if(!clientId||!secretRef)throw Object.assign(new Error('Provider application credentials are not configured.'),{code:'PROVIDER_CREDENTIALS_NOT_CONFIGURED',status:503});
      const clientSecret=await secrets.get(secretRef,{name:`marketplace/${provider}/client-secret`,scope:'installation'});
      return {clientId,clientSecret};
    };
    const webhook=createMarketplaceHttpHandler({pool:identityPool,adapters:{ifood,keeta,'99food':food99},accountResolver:accounts,accountWriter:writer,
      keetaApplicationCredentials:()=>applicationCredentials('keeta'),logger:requestLogger});
    const base=process.env.PUBLIC_BASE_URL;
    const callback=validPublicUrl(base?new URL('/?marketplace=keeta',base).toString():null);
    const keetaWebhookBase=validPublicUrl(base?new URL('/api/marketplace/keeta/webhooks/',base).toString():null);
    let admin=null;
    if(callback){
      const accountService=createMarketplaceAccountService({pool:identityPool,accountWriter:writer,secretProvider:secrets,adapters:{ifood,keeta,'99food':food99},applicationCredentials,publicCallbackUrl:callback,keetaWebhookBaseUrl:keetaWebhookBase});
      const marketplaceRuntime=createMarketplaceRuntime({pool:identityPool,adapters:{ifood,keeta,'99food':food99},accountResolver:accounts,logger:requestLogger});
      admin=createMarketplaceAdminHandler({identityService,accountService,adminService,marketplaceRuntime,accountWriter:writer,logger:requestLogger,allowedOrigin:ALLOWED_ORIGINS});
    }
    return {webhook,admin};
  })();
  return marketplaceHttpPromise;
}
const resolvedSecretProvider=secretProvider?Object.freeze({
  get:(...args)=>Promise.resolve(secretProvider).then(provider=>provider.get(...args)),
  put:(...args)=>Promise.resolve(secretProvider).then(provider=>provider.put(...args)),
  remove:(...args)=>Promise.resolve(secretProvider).then(provider=>provider.remove(...args))
}):null;
const officialSmtpEnabled=process.env.ROTAMOTO_OFFICIAL_OPERATOR_CONFIG==='true'&&CONFIG.databaseName==='rotamoto'&&resolvedSecretProvider&&process.env.ROTAMOTO_SMTP_CONFIG_FILE;
const e2eSmtpRuntime=CONFIG.databaseName==='rotamoto_e2e';
const e2eSmtpPolicy=resolveE2eSmtpPolicy({enabled:process.env.ROTAMOTO_E2E_EXTERNAL_SMTP_ENABLED,nodeEnv:CONFIG.nodeEnv,
  databaseName:CONFIG.databaseName,databaseSessionUser:CONFIG.databaseSessionUser,runtimeRole:process.env.ROTAMOTO_E2E_RUNTIME_ROLE,
  campaign:process.env.ROTAMOTO_E2E_CAMPAIGN,secretProviderAvailable:Boolean(resolvedSecretProvider),
  allowedRecipients:process.env.ROTAMOTO_E2E_SMTP_ALLOWED_RECIPIENTS});
const e2eSmtpEnabled=e2eSmtpPolicy.enabled;
const e2ePrivateRoot=path.join(__dirname,'.rotamoto-private','e2e');
const smtpConfiguration=officialSmtpEnabled
  ?createSmtpConfigurationService({pool:identityPool,secretProvider:resolvedSecretProvider,configFile:process.env.ROTAMOTO_SMTP_CONFIG_FILE,
    existingConfig:CONFIG.smtp,target:'official'})
  :e2eSmtpEnabled?createSmtpConfigurationService({pool:identityPool,secretProvider:resolvedSecretProvider,
    configFile:path.join(e2ePrivateRoot,'smtp-config.json'),existingConfig:null,target:'e2e',
    diagnosticFile:path.join(e2ePrivateRoot,'audit','smtp-diagnostics.jsonl'),
    allowedRecipients:e2eSmtpPolicy.allowedRecipients,
    audit:(action,details)=>appendOperatorAudit(action,details,{file:path.join(e2ePrivateRoot,'audit','operator-audit.jsonl'),
      actorRef:'operator:termux-e2e-bootstrap'})}):null;
let smtpProviderPromise=null;
const emailProvider=smtpConfiguration?{send:message=>smtpConfiguration.sendInvitation(message)}:!e2eSmtpRuntime&&CONFIG.smtp?.host?{async send(message){if(!smtpProviderPromise)smtpProviderPromise=(async()=>{const secrets=await secretProvider;if(!secrets)throw new Error('Secret provider indisponível.');const password=await secrets.get(CONFIG.smtp.passwordRef,{name:'smtp/password',scope:'installation'});return createSmtpMailProvider({...CONFIG.smtp,password})})();return (await smtpProviderPromise).send(message)}}:null;
let nativeMfaPromise=null;
const mfaProvider=secretProvider?{async verify(input){if(!nativeMfaPromise)nativeMfaPromise=(async()=>createNativeMfaProvider({secretProvider:await secretProvider}))();return (await nativeMfaPromise).verify(input)}}:null;
async function authorizeInitialBootstrap({action,context}){
  const req=context?.request;
  const peer=String(req?.socket?.remoteAddress||'').replace(/^::ffff:/u,'');
  const capability=req?.headers?.['x-rotamoto-bootstrap-authorization'];
  let originHost='';
  try{originHost=new URL(req?.headers?.origin||'').hostname.toLowerCase()}catch(_){}
  if(action!=='tenant.owner.provision'||!['127.0.0.1','::1'].includes(peer)||
    !['127.0.0.1','::1','localhost'].includes(originHost)||
    typeof capability!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(capability))
    throw new Error('Local one-time deployment authorization required.');
  const e2eBootstrapEnabled=CONFIG.nodeEnv==='test'&&CONFIG.databaseName==='rotamoto_e2e'&&process.env.ROTAMOTO_E2E_CAMPAIGN==='0243';
  const localOnlyEnabled=(process.env.ROTAMOTO_OFFICIAL_OPERATOR_CONFIG==='true'&&CONFIG.databaseName==='rotamoto')||e2eBootstrapEnabled;
  if(context?.requestedLocalOnly===true&&!isLocalOnlyBootstrapRequest(req,{enabled:localOnlyEnabled,databaseName:CONFIG.databaseName,e2eCampaign:e2eBootstrapEnabled?'0243':null}))
    throw new Error('Loopback-only installation mode unavailable.');
  return {actorRef:'local-deployment-operator',localOnly:context?.requestedLocalOnly===true,
    bootstrapCapabilityDigest:crypto.createHash('sha256').update(capability,'utf8').digest()};
}
const identityService=createIdentityService({pool:identityPool,authorizeProvisioner:authorizeInitialBootstrap,
  requireBootstrapAuthorization:true,emailProvider,mfaProvider,secretProvider});
const bootstrapReadiness=async req=>{
  const e2eBootstrapEnabled=CONFIG.nodeEnv==='test'&&CONFIG.databaseName==='rotamoto_e2e'&&process.env.ROTAMOTO_E2E_CAMPAIGN==='0243';
  const localOnlyEnabled=(process.env.ROTAMOTO_OFFICIAL_OPERATOR_CONFIG==='true'&&CONFIG.databaseName==='rotamoto')||e2eBootstrapEnabled;
  const result={mfaKeystoreConfigured:false,smtpTransportConfigured:false,invitationDeliveryConfigured:false,
    bootstrapTarget:e2eBootstrapEnabled?'e2e':'official',
    localOnlyBootstrapAvailable:isLocalOnlyBootstrapRequest(req,{enabled:localOnlyEnabled,databaseName:CONFIG.databaseName,e2eCampaign:e2eBootstrapEnabled?'0243':null})};
  if(!secretProvider)return result;
  try{
    const secrets=await secretProvider;
    result.mfaKeystoreConfigured=Boolean(secrets&&typeof secrets.get==='function'&&typeof secrets.put==='function'&&typeof secrets.remove==='function');
    if(smtpConfiguration){result.smtpTransportConfigured=result.mfaKeystoreConfigured&&await smtpConfiguration.transportReadiness();
      result.invitationDeliveryConfigured=result.mfaKeystoreConfigured&&await smtpConfiguration.readiness();return result}
    if(e2eSmtpRuntime)return result;
    const smtp=CONFIG.smtp;
    if(result.mfaKeystoreConfigured&&smtp?.host&&smtp?.user&&smtp?.passwordRef&&smtp?.from&&smtp?.baseUrl&&
      Number.isInteger(smtp.port)&&smtp.port>=1&&smtp.port<=65535){
      const password=await secrets.get(smtp.passwordRef,{name:'smtp/password',scope:'installation'});
      result.smtpTransportConfigured=typeof password==='string'&&password.length>0;
      result.invitationDeliveryConfigured=result.smtpTransportConfigured&&Boolean(smtp.baseUrl);
    }
  }catch(_){ /* Readiness is fail-closed without surfacing secret-store diagnostics. */ }
  return result;
};
const LOG_FIELDS=new Set(['event','requestId','method','path','status','durationMs','errorCode','diagnosticCode','code','host','port','environment','signal']);
const requestLogger=entry=>{
  const safe={};
  for(const [key,value] of Object.entries(entry||{})){
    if(!LOG_FIELDS.has(key))continue;
    if(key==='path')safe.path=sanitizeLogPath(value);
    else if(key==='requestId'&&typeof value==='string'&&/^[0-9a-f-]{36}$/iu.test(value))safe.requestId=value;
    else if(['event','method','errorCode','diagnosticCode','code','environment','signal'].includes(key)&&typeof value==='string'&&/^[a-zA-Z0-9_.-]{1,80}$/u.test(value))safe[key]=value;
    else if(['status','durationMs','port'].includes(key)&&Number.isFinite(Number(value)))safe[key]=Number(value);
    else if(key==='host'&&typeof value==='string'&&/^[a-zA-Z0-9.:[\]-]{1,120}$/u.test(value))safe.host=value;
  }
  console.info(JSON.stringify(safe));
};
const runtimeMetrics=createRuntimeMetrics();
const queueMetrics=createQueueMetrics({pool:identityPool,tenantResolver:async()=>[]});
const queueMetricsHttp=createQueueMetricsHttpHandler({identityService,metrics:queueMetrics,logger:requestLogger});
const identityHttp=createIdentityHttpHandler({identityService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS,bootstrapReadiness,smtpConfiguration});
let mediaProviderPromise=null;
async function getMediaStorage(){if(!CONFIG.mediaDirectory)return createMediaStorage();if(!mediaProviderPromise)mediaProviderPromise=createFilesystemObjectStore({directory:CONFIG.mediaDirectory}).then(objectStore=>createMediaStorage({objectStore}));return mediaProviderPromise}
const mediaStorage=Object.freeze({configured:()=>Boolean(CONFIG.mediaDirectory),status:()=>CONFIG.mediaDirectory?{configured:true,provider:'filesystem-v1'}:{configured:false,provider:null},
  async storeProof(value){return(await getMediaStorage()).storeProof(value)},async validateReference(ref,metadata){return(await getMediaStorage()).validateReference(ref,metadata)},
  async read(ref,metadata){return(await getMediaStorage()).read(ref,metadata)},async remove(ref){return(await getMediaStorage()).remove(ref)}});
const proofMediaHttp=createProofMediaHttpHandler({identityService,mediaStorage,allowedOrigin:ALLOWED_ORIGINS});
const driverAvailabilityService=createDriverAvailabilityService();
const restaurantDriverQueueService=createRestaurantDriverQueueService({
  qrKey:CONFIG.deliveryQrKeyRef&&secretProvider?()=>Promise.resolve(secretProvider).then(provider=>provider.get(CONFIG.deliveryQrKeyRef,{name:`delivery/qr-signing-key/${CONFIG.deliveryQrKeyId}`,scope:'installation'})):null,
  qrKid:CONFIG.deliveryQrKeyId||null
});
const syncService=createSyncService({mediaStorage,driverAvailability:driverAvailabilityService,restaurantDriverQueue:restaurantDriverQueueService});
const syncHttp=createSyncHttpHandler({identityService,syncService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const financeHttp=createFinanceHttpHandler({identityService,financeService:createFinanceService(),logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const domainQueryService=createDomainQueryService({repository:createDomainQueryRepository()});
const domainQueryHttp=createDomainQueryHttpHandler({identityService,queryService:domainQueryService,logger:()=>{}});
const driverAvailabilityHttp=createDriverAvailabilityHttpHandler({identityService,service:driverAvailabilityService,logger:requestLogger,allowedOrigin:ALLOWED_ORIGINS});
const restaurantDriverQueueHttp=createRestaurantDriverQueueHttpHandler({identityService,service:restaurantDriverQueueService,logger:requestLogger,allowedOrigin:ALLOWED_ORIGINS});
const deliveryQrService=CONFIG.deliveryQrKeyRef&&secretProvider?createDeliveryQrService({
  secretProvider:{get:(ref,context)=>Promise.resolve(secretProvider).then(provider=>provider.get(ref,context))},
  keyRef:CONFIG.deliveryQrKeyRef,kid:CONFIG.deliveryQrKeyId
}):null;
const deliveryQrHttp=createDeliveryQrHttpHandler({identityService,queryService:domainQueryService,qrService:deliveryQrService,logger:()=>{}});
const routeDistanceProvider=createRouteDistanceProvider(CONFIG.routeDistance,{apiKey:process.env.ROUTEMOTO_ROUTE_DISTANCE_API_KEY});
const logisticsService=createLogisticsService({assignDeliveryToRoute:syncService.assignDeliveryToRoute,routeDistanceProvider,driverAvailability:driverAvailabilityService});
const logisticsHttp=createLogisticsHttpHandler({identityService,logisticsService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const territorialAnalyticsHttp=createTerritorialAnalyticsHttpHandler({identityService,service:createTerritorialAnalyticsService(),logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const adminService=createAdminService({repository:createAdminRepository()});
const adminHttp=createAdminHttpHandler({identityService,adminService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const platformAdminHttp=createPlatformAdminHttpHandler({identityService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const marketplaceUnavailableHttp=createMarketplaceUnavailableHandler({identityService,logger:()=>{},allowedOrigin:ALLOWED_ORIGINS});
const backupControlGid=parseGid(process.env.ROTAMOTO_BACKUP_CONTROL_GROUP_GID);
const backupAdminAudit=process.env.ROTAMOTO_BACKUP_ADMIN_AUDIT_LOG
  ? createBackupAdminAuditLogger(process.env.ROTAMOTO_BACKUP_ADMIN_AUDIT_LOG) : null;
const backupControlStore=process.env.ROTAMOTO_BACKUP_CONTROL_DIRECTORY&&backupAdminAudit&&backupWebProcessAllowed()
  ? createBackupControlStore({directory:process.env.ROTAMOTO_BACKUP_CONTROL_DIRECTORY,sharedGroupGid:backupControlGid}) : null;
const backupDestinationStore=backupControlStore&&process.env.ROTAMOTO_BACKUP_DESTINATION_KEY_FILE
  ? createBackupDestinationStore({directory:process.env.ROTAMOTO_BACKUP_CONTROL_DIRECTORY,keyFile:process.env.ROTAMOTO_BACKUP_DESTINATION_KEY_FILE,
    test:process.env.NODE_ENV==='test',sharedGroupGid:backupControlGid}) : null;
const backupAdminHttp=backupControlStore?createBackupAdminHttpHandler({identityService,store:backupControlStore,destinationStore:backupDestinationStore,
  adminUserIds:(process.env.ROTAMOTO_BACKUP_ADMIN_USER_IDS||'').split(',').map(value=>value.trim()).filter(Boolean),
  logger:requestLogger,audit:backupAdminAudit,allowedOrigin:ALLOWED_ORIGINS}):null;


function json(res,status,payload){const body=JSON.stringify(payload),origin=res.req?.headers.origin;const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'",'Vary':'Origin',...(CONFIG.production?{'Strict-Transport-Security':'max-age=31536000; includeSubDomains'}:{}),...(res.req?.requestId?{'X-Request-ID':res.req.requestId}:{})};if(ALLOWED_ORIGINS.includes(origin)){headers['Access-Control-Allow-Origin']=origin;headers['Access-Control-Allow-Credentials']='true'}res.writeHead(status,headers);res.end(body)}
function assertLoopbackHost(host=HOST){const value=String(host).toLowerCase().replace(/^\[|\]$/g,'');if(!['127.0.0.1','::1','localhost'].includes(value))throw new Error('O servidor de integrações não possui autenticação de usuário; mantenha HOST em loopback e exponha acesso remoto somente por um proxy autenticado que encaminhe para loopback.');return true}
let shuttingDown=false;
async function databaseReadiness(pool=identityPool){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout='1500ms'");
    const result=await client.query(`SELECT current_user AS role,
      to_regclass('rotamoto.domain_records') IS NOT NULL AS domain_ready,
      to_regclass('rotamoto.sync_installations') IS NOT NULL AS sync_installations_ready,
      EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('rotamoto.sessions') AND attname='mfa_verified_at' AND NOT attisdropped) AS mfa_schema_ready,
      EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('rotamoto.memberships') AND attname='driver_id' AND NOT attisdropped) AS membership_driver_ready,
      to_regclass('rotamoto.logistics_providers') IS NOT NULL AND to_regclass('rotamoto.delivery_fulfillments') IS NOT NULL
        AND to_regclass('rotamoto.dispatch_attempts') IS NOT NULL AS logistics_schema_ready,
      to_regclass('rotamoto.delivery_geo_snapshots') IS NOT NULL AS territorial_analytics_schema_ready,
      to_regclass('rotamoto.driver_availability') IS NOT NULL AND to_regclass('rotamoto.driver_availability_commands') IS NOT NULL AS driver_availability_schema_ready,
      to_regclass('rotamoto.marketplace_event_inbox') IS NOT NULL AND to_regclass('rotamoto.marketplace_account_routes') IS NOT NULL AS marketplace_schema_ready`);
    await client.query('COMMIT');
    return result.rows[0]?.role==='rotamoto_app'&&result.rows[0]?.domain_ready===true&&result.rows[0]?.sync_installations_ready===true&&result.rows[0]?.mfa_schema_ready===true&&result.rows[0]?.membership_driver_ready===true&&result.rows[0]?.logistics_schema_ready===true&&result.rows[0]?.territorial_analytics_schema_ready===true&&result.rows[0]?.driver_availability_schema_ready===true&&result.rows[0]?.marketplace_schema_ready===true;
  }catch(error){try{await client.query('ROLLBACK')}catch(_){}throw error}
  finally{client.release()}
}
async function route(req,res,dependencies={}){
  const logger=dependencies.logger||requestLogger;
  const readiness=dependencies.databaseReadiness||databaseReadiness;
  const startedAt=Date.now();
  req.requestId=crypto.randomUUID();
  res.req=req;
  req.clientIp=resolveClientAddress(req,CONFIG);
  if(!hostAllowed(req.headers.host,CONFIG.allowedHosts,CONFIG.production)){logger({event:'http.rejected_host',requestId:req.requestId});return json(res,421,{error:{code:'HOST_INVALID',message:'Host não permitido.'},requestId:req.requestId});}
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  if(CONFIG.production)res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
  if(ALLOWED_ORIGINS.includes(req.headers.origin)){res.setHeader('Access-Control-Allow-Origin',req.headers.origin);res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Vary','Origin')}
  const u=new URL(req.url,`http://${req.headers.host||'localhost'}`);
  try{
    if(req.method==='OPTIONS'){
      if(!ALLOWED_ORIGINS.includes(req.headers.origin))return json(res,403,{error:{code:'ORIGIN_INVALID',message:'Origem não permitida.'},requestId:req.requestId});
      res.writeHead(204,{'Access-Control-Allow-Origin':req.headers.origin,'Access-Control-Allow-Credentials':'true',
        'Access-Control-Allow-Headers':'Content-Type, X-CSRF-Token',
        'Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,OPTIONS','Access-Control-Max-Age':'600','Vary':'Origin','X-Request-ID':req.requestId});
      return res.end();
    }
    if(shuttingDown&&u.pathname!=='/health/live')return json(res,503,{status:'shutting_down',requestId:req.requestId});
    if(await identityHttp(req,res))return;
    if(await queueMetricsHttp(req,res))return;
    if(u.pathname.startsWith('/api/admin/integrations/')){
      const handlers=await getMarketplaceHttp();
      if(handlers?.admin&&await handlers.admin(req,res))return;
      if(/\/(?:authorize|complete|accounts\/[^/]+\/disable)$/u.test(u.pathname))return json(res,503,{error:{code:'MARKETPLACE_ACCOUNT_LIFECYCLE_UNAVAILABLE',message:'Configure HTTPS público, credenciais do aplicativo e o resolver privilegiado para conectar contas.'},requestId:req.requestId});
    }
    if(u.pathname.startsWith('/api/admin/marketplace/')){
      const handlers=await getMarketplaceHttp();
      if(handlers?.admin&&await handlers.admin(req,res))return;
    }
    if(await marketplaceUnavailableHttp(req,res))return;
    if(u.pathname.startsWith('/api/admin/backup')){
      if(!backupAdminHttp)return json(res,503,{error:{code:'BACKUP_ADMIN_NOT_CONFIGURED',message:'Central de backup indisponível neste servidor.'},requestId:req.requestId});
      if(await backupAdminHttp(req,res))return;
    }
    if(await adminHttp(req,res))return;
    if(await platformAdminHttp(req,res))return;
    if(u.pathname.startsWith('/api/marketplace/')){
      const handlers=await getMarketplaceHttp();
      if(handlers?.webhook&&await handlers.webhook(req,res))return;
      return json(res,503,{error:{code:'MARKETPLACE_RUNTIME_UNAVAILABLE',message:'A integração ainda não está configurada neste servidor.'},requestId:req.requestId});
    }
    if(await proofMediaHttp(req,res))return;
    if(await financeHttp(req,res))return;
    if(await domainQueryHttp(req,res))return;
    if(await driverAvailabilityHttp(req,res))return;
    if(await restaurantDriverQueueHttp(req,res))return;
    if(await deliveryQrHttp(req,res))return;
  if(await territorialAnalyticsHttp(req,res))return;
  if(await logisticsHttp(req,res))return;
    if(await syncHttp(req,res))return;
    if(req.headers.origin&&!ALLOWED_ORIGINS.includes(req.headers.origin))return json(res,403,{error:'FORBIDDEN',message:'Origem não permitida.'});
    if(/^\/api\/(?:ifood|99food|keeta)(?:\/|$)/iu.test(u.pathname))return json(res,503,{error:{code:'PROVIDER_BLOCKED_EXTERNAL',message:'A integração externa ainda não foi validada e habilitada.'},requestId:req.requestId});
    if(!['GET','POST'].includes(req.method))return json(res,405,{error:'METHOD_NOT_ALLOWED',message:'Método não permitido.'});
    if(req.method==='GET'&&u.pathname==='/health/metrics')return json(res,200,{service:'rotamoto-api',...runtimeMetrics.snapshot(),requestId:req.requestId});
    if(req.method==='GET'&&['/health','/health/live'].includes(u.pathname))return json(res,200,{ok:true,status:'live',service:'rotamoto-api',time:new Date().toISOString(),requestId:req.requestId});
    if(req.method==='GET'&&u.pathname==='/health/ready'){
      try{const ready=await readiness(dependencies.pool||identityPool);return json(res,ready?200:503,{status:ready?'ready':'not_ready',service:'rotamoto-api',dependencies:{postgres:ready?'ready':'unavailable'},time:new Date().toISOString(),requestId:req.requestId})}
      catch(_){return json(res,503,{status:'not_ready',service:'rotamoto-api',dependencies:{postgres:'unavailable'},time:new Date().toISOString(),requestId:req.requestId})}
    }
    return json(res,404,{error:'NOT_FOUND',message:'Rota não encontrada.'});
  }catch(err){const status=Number.isInteger(err.status)&&err.status>=400&&err.status<=599?err.status:500;const code=typeof err.code==='string'&&/^[A-Z][A-Z0-9_]{1,63}$/u.test(err.code)?err.code:'INTERNAL_ERROR';req.apiErrorCode=code;return json(res,status,{error:{code:status>=500?'INTERNAL_ERROR':code,message:status>=500?'Falha interna ao processar a solicitação.':'Solicitação inválida.'},requestId:req.requestId})}
  finally{
    const status=res.statusCode||500,durationMs=Date.now()-startedAt;
    const category=u.pathname==='/health/metrics'||u.pathname==='/health/ready'||u.pathname==='/health/live'||u.pathname==='/health'?'health':
      u.pathname==='/api/sync'||u.pathname.startsWith('/api/sync/')?'sync':u.pathname.startsWith('/api/')?'api':'other';
    runtimeMetrics.record({method:req.method,category,status,durationMs});
    try{logger({requestId:req.requestId,method:req.method,path:sanitizeLogPath(u.pathname),status,durationMs,...(req.apiErrorCode?{errorCode:req.apiErrorCode}:{})})}catch(_) {}
  }
}

async function startServer({pool=identityPool,config=CONFIG,logger=requestLogger}={}){
  assertLoopbackHost(config.host);
  const identityResult=await pool.query('SELECT current_database() AS database,current_user AS role,session_user AS session_role');
  if(identityResult.rows?.[0]?.database!==config.databaseName||identityResult.rows?.[0]?.role!==config.databaseUser||
    identityResult.rows?.[0]?.session_role!==config.databaseSessionUser)
    throw Object.assign(new Error('Runtime PostgreSQL identity does not match configured target.'),{code:'DATABASE_IDENTITY_MISMATCH'});
  if(config.mediaDirectory)await getMediaStorage();
  if(!await databaseReadiness(pool))throw new Error('Schema PostgreSQL incompatível com a versão do servidor.');
  const server=http.createServer({maxHeaderSize:16*1024},(req,res)=>route(req,res,{pool,logger,databaseReadiness}));
  server.requestTimeout=config.requestTimeoutMs;server.headersTimeout=config.headersTimeoutMs;server.keepAliveTimeout=config.keepAliveTimeoutMs;server.maxHeadersCount=100;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port,config.host,resolve)});
  logger({event:'http.started',host:config.host,port:config.port,environment:config.nodeEnv});
  let closing;
  const shutdown=signal=>{
    if(closing)return closing;
    shuttingDown=true;logger({event:'http.shutdown_started',signal});
    closing=gracefulShutdown({server,pool,timeoutMs:config.shutdownTimeoutMs,onTimeout:()=>logger({event:'http.shutdown_timeout'})})
      .then(()=>logger({event:'http.stopped'}),error=>{logger({event:'http.shutdown_error',code:/^[A-Z0-9_]{2,10}$/u.test(error?.code||'')?error.code:'SHUTDOWN_ERROR'});process.exitCode=1})
      .finally(async()=>{process.removeListener('SIGTERM',onSigterm);process.removeListener('SIGINT',onSigint);await marketplaceResolverPool?.end().catch(()=>{})});
    return closing;
  };
  const onSigterm=()=>{void shutdown('SIGTERM')};const onSigint=()=>{void shutdown('SIGINT')};
  process.once('SIGTERM',onSigterm);process.once('SIGINT',onSigint);
  return{server,shutdown,removeSignalHandlers(){process.removeListener('SIGTERM',onSigterm);process.removeListener('SIGINT',onSigint)}};
}

if(require.main===module){startServer().catch(error=>{console.error(JSON.stringify({event:'http.start_failed',code:/^[A-Z0-9_]{2,10}$/u.test(error?.code||'')?error.code:'STARTUP_CONFIGURATION_OR_DATABASE'}));process.exitCode=1;identityPool.end().catch(()=>{});});}
module.exports={route,assertLoopbackHost,runtimeDatabaseConnectionString,databaseReadiness,startServer,runtimeMetrics,PROVIDERS,CONFIG};
