---
title: Surviving outages in an external service
date: 2026-02-17 09:42:27
updated: 2026-03-02 16:32:17
publish: true
tags:
  - ZZOL
  - circuit-breaker
  - retry
series: ZZOL Dev Log
---
In `ZZOL` I worked on handling outages in an external service. We upload QR codes to Oracle Object Storage, and when that service was unstable, the whole system felt it. This post records what I thought about while adding a Circuit Breaker and Retry.

## The problem

ZZOL creates a QR code whenever a room is created, and other players use that QR code to join the room. The flow looks like this.

```
Create Room Request
    |
    v
Room created (Redis)
    |
    v
QR Code image generated (ZXing)
    |
    v
Upload to Oracle Object Storage    <-- external service call
    |
    v
Generate Public URL
    |
    v
Broadcast QR Code URL via WebSocket
```

QR code generation was already asynchronous (`@Async`). The room is created right away, and the QR code is generated in the background and then sent to the client over WebSocket. So an Oracle Object Storage outage never blocked the room creation response itself.

It still wasn't problem-free, though.

### What if Oracle Object Storage is unstable?

Oracle Object Storage is an external service. It can fail for many reasons: network problems, an outage on the Oracle Cloud side, DNS issues, and so on. In production we were in fact seeing occasional upload failures in the logs.

The problem is easy to see in the code before the change.

```java
@Override
public String upload(@NonNull String contents, byte[] data) {
    try {
        return uploadQrCodeToObjectStorage(contents, data);
    } catch (Exception e) {
        throw new StorageServiceException(
            RoomErrorCode.QR_CODE_UPLOAD_FAILED,
            RoomErrorCode.QR_CODE_UPLOAD_FAILED.getMessage(), e);
    }
}
```

It tries once and throws as soon as that attempt fails. This caused two problems.

First, **it fails immediately even on a transient error.** A transient problem like a brief network drop can often be fixed by trying once or twice more. With no retry logic, though, one failure is the end of it, and the user has to type in the room code by hand because there is no QR code.

Second, **it wastes resources during a sustained outage.** Even when Oracle Object Storage is completely down, every new room still triggers an upload attempt. Each of those calls is going to fail anyway, but it still holds an async thread and waits until the timeout. If many rooms are created at once, the async thread pool can run dry.

Here is the summary.

```
+-------------------------------------------------------------------+
|               Failure Type vs Behavior                            |
+-------------------------------------------------------------------+
|                                                                   |
|  Failure Type         Before              After                   |
|  -----------------------------------------------------------------|
|                                                                   |
|  Transient            Fail immediately    Retry and recover       |
|  (network blip,       -> no QR code       -> QR code delivered    |
|   timeout)                                                        |
|                                                                   |
|  -----------------------------------------------------------------|
|                                                                   |
|  Persistent           Retry every time    Fail fast               |
|  (Oracle Cloud        -> wasted resource  -> protect resources    |
|   outage)             -> thread pool busy -> fast response        |
|                                                                   |
+-------------------------------------------------------------------+
```

We needed Retry to recover from transient failures and a Circuit Breaker to cut off calls quickly during a sustained outage.

## Why a Circuit Breaker and Retry

### Were there other options?

Honestly, a plain retry is enough to handle transient failures. Couldn't I just loop twice? Sure, but that doesn't cover everything.

Think about a sustained outage. Say Oracle Object Storage is completely down for 30 minutes. Every room created during those 30 minutes gets two upload attempts, so 100 new rooms means 200 failed calls. Each call waits until its timeout (usually a few seconds), which puts a lot of load on the async thread pool.

A circuit breaker solves this. Once failures pile up past a certain rate, it stops making the call at all. The idea is "don't even try if it's going to fail anyway." After a set amount of time, it carefully tries again to see whether the service has recovered.

### Why Resilience4j

Spring Cloud Circuit Breaker supports several implementations, including Resilience4j, Hystrix, Sentinel, and Spring Retry. I picked Resilience4j.

Hystrix was built by Netflix and was once the de facto standard, but it went into maintenance mode in 2018. It gets no new features, and compatibility with Spring Boot 3.x isn't guaranteed. Sentinel is a library from Alibaba and is strong at flow control, but there are few examples of it in use in Korea and its community is relatively small. Spring Retry is fine for plain retries, but it can't do the finer state management a circuit breaker needs (sliding windows, HALF_OPEN, and so on).

Resilience4j fit best at this point: it supports Java 17+, has official Spring Boot 3.x support, and has a light, modular design. Circuit breaker, retry, rate limiter, bulkhead, and the rest come as separate modules, so you only pull in what you need. This time I used only two of them, the circuit breaker and retry.

## Retry design

### Choosing the settings

```yaml
resilience4j:
  retry:
    retry-aspect-order: 2
    instances:
      oracleStorage:
        maxAttempts: 2
        waitDuration: 500ms
        retryExceptions:
          - java.io.IOException
          - com.oracle.bmc.model.BmcException
          - java.lang.RuntimeException
```

**maxAttempts: 2**

I started with 3 and then lowered it to 2. QR code upload runs asynchronously, so the user isn't waiting on it directly. I still wanted to cut down how long it held an async thread. An upload to Oracle Object Storage takes a few hundred ms per image. With maxAttempts at 3, the worst case adds two more attempts of `500ms (wait) + upload time` each.

In practice, most transient failures (brief network drops and the like) recover after a single retry. If the second attempt also fails, it is more likely a sustained outage than a transient one, and at that point it should be the circuit breaker's job.

**waitDuration: 500ms**

This is the interval between retries. If it is too short, we retry before the problem has cleared. If it is too long, the async thread is held longer. The average response time for an Oracle Object Storage upload is 200 to 400ms, so I set it to 500ms.

**retryExceptions**

Which exceptions to retry on was also an important decision. At first I only listed `IOException` and `BmcException`, and later added `RuntimeException` as well, because there were cases where the Oracle OCI SDK throws a RuntimeException internally.

Retrying on every exception is dangerous, though. A programming error like `IllegalArgumentException` gives the same result no matter how many times you retry it. Only the exceptions listed in retryExceptions are retried, and everything else fails right away.

### Why I separated exceptions that shouldn't be retried

I checked this in a test as well.

```java
@Test
@DisplayName("retryExceptions에 없는 예외는 리트라이하지 않는다")
void retryExceptions에_없는_예외는_리트라이_안함() {
    when(objectStorage.putObject(any(PutObjectRequest.class)))
            .thenThrow(new IllegalArgumentException("Invalid argument"));

    Supplier<String> decoratedSupplier = Retry.decorateSupplier(
            retry,
            () -> storageService.upload("test", "data".getBytes())
    );

    assertThatThrownBy(decoratedSupplier::get)
            .isInstanceOf(IllegalArgumentException.class);

    // Called only once (no retry)
    verify(objectStorage, times(1)).putObject(any(PutObjectRequest.class));
}
```

`IllegalArgumentException` isn't in retryExceptions, so it fails immediately without a retry. Passing a bad argument won't be fixed by trying again.

## Circuit Breaker design

### Choosing the settings

```yaml
resilience4j:
  circuitbreaker:
    circuit-breaker-aspect-order: 1
    instances:
      oracleStorage:
        slidingWindowType: COUNT_BASED
        slidingWindowSize: 10
        failureRateThreshold: 50
        waitDurationInOpenState: 30s
        permittedNumberOfCallsInHalfOpenState: 3
        automaticTransitionFromOpenToHalfOpenEnabled: true
        recordExceptions:
          - java.io.IOException
          - com.oracle.bmc.model.BmcException
          - java.lang.RuntimeException
```

The circuit breaker's state transitions look like this.

```
                    failure rate < 50%
              +------------------------+
              |                        |
              v                        |
         +---------+             +-----------+
  ------>| CLOSED  |------------>|   OPEN    |
         +---------+ failure    +-----------+
              ^       rate >= 50%      |
              |                        | after 30s
              |                        v
              |                 +------------+
              +-----------------|  HALF_OPEN |
                success rate    +------------+
                 sufficient      3 trial calls
```

Here is why I chose each value.

**slidingWindowType: COUNT_BASED**

I chose count-based (COUNT_BASED) over time-based (TIME_BASED). QR code uploads only happen when a room is created, so the call rate is uneven. With a time-based window, just one or two failures during a quiet period could count as a 100% failure rate and open the circuit. A count-based window waits for at least 10 samples before making a call, so it is more stable.

**slidingWindowSize: 10 + failureRateThreshold: 50**

The circuit opens if 5 or more of the last 10 calls fail. I thought for a while about whether "5 out of 10" was the right threshold.

If it is too small (for example, 3 out of 5), the circuit opens even on transient failures and overreacts. If it is too large (for example, 25 out of 50), calls are only blocked once the outage is well underway, so it does less to protect resources.

I based it on ZZOL's traffic. During peak hours, 10 to 20 rooms are created per minute, so 10 calls is roughly 30 seconds to a minute's worth. I judged that to be enough samples to tell a transient problem from a sustained outage.

**waitDurationInOpenState: 30s**

Once the circuit is OPEN, it blocks every call for 30 seconds. After 30 seconds it moves to HALF_OPEN and sends trial calls.

Why 30 seconds? When Oracle Object Storage goes down, it usually either recovers within a few minutes or turns into a long outage. 30 seconds gives a short outage time to recover, and if it is a long outage, the trial calls in HALF_OPEN fail again and the circuit goes back to OPEN.

**permittedNumberOfCallsInHalfOpenState: 3**

HALF_OPEN allows 3 trial calls. Allowing only 1 could lead to a wrong decision because of something transient like network jitter, and allowing too many could put load on a service that is still unstable. With 3, at least 2 have to succeed before the circuit moves to CLOSED, which is a reasonable way to judge whether the service has recovered.

**automaticTransitionFromOpenToHalfOpenEnabled: true**

This makes the OPEN to HALF_OPEN transition automatic. If it is `false`, the circuit only moves to HALF_OPEN when a new call arrives while it is OPEN. But there may be no calls for a while after the circuit opens. With automatic transition on, the circuit moves to HALF_OPEN by itself after 30 seconds, and the next call can be used as a trial right away.

### aspect-order: why the order matters

```yaml
circuit-breaker-aspect-order: 1
retry-aspect-order: 2
```

The smaller the number, the further out the AOP layer is. So the call order is:

```
Request --> CircuitBreaker (order=1) --> Retry (order=2) --> actual method
```

When the circuit is OPEN, the call is blocked before it ever reaches Retry. When the circuit is CLOSED, Retry does its retries on the inside, and only the final result (success or failure) is recorded in the CircuitBreaker.

What happens if Retry is on the outside instead?

```
+-------------------------------------------------------------------+
|                   Aspect Order Comparison                         |
+-------------------------------------------------------------------+
|                                                                   |
|  Order            Circuit OPEN         Circuit CLOSED             |
|  -----------------------------------------------------------------|
|                                                                   |
|  CB -> Retry      Block immediately,   Retry first, then record  |
|  (correct)        no retry attempt     final result to CB         |
|                                                                   |
|  -----------------------------------------------------------------|
|                                                                   |
|  Retry -> CB      CallNotPermitted     Each attempt recorded     |
|  (wrong)          thrown twice,         to CB separately,         |
|                   pointless retry      failure count inflated    |
|                                                                   |
+-------------------------------------------------------------------+
```

Retrying is pointless while the circuit is open. With the CircuitBreaker on the outside, an OPEN circuit blocks the call before it gets to Retry.

When the circuit is CLOSED, Retry does its retries on the inside. If the call eventually succeeds after retrying, the CircuitBreaker records a success. If it still fails after retrying, it records a failure. From the circuit breaker's point of view, it only sees the final result, retries included.

## Implementation

### Designing the fallback method

```java
@Override
@CircuitBreaker(name = "oracleStorage", fallbackMethod = "uploadFallback")
@Retry(name = "oracleStorage")
public String upload(@NonNull String contents, byte[] data) {
    if (data.length == 0) {
        throw new StorageServiceException(
            RoomErrorCode.QR_CODE_UPLOAD_FAILED, "QR 이미지 바이트가 비어 있습니다.");
    }
    return doUpload(contents, data);
}
```

Two things changed from the old code: the `@CircuitBreaker` and `@Retry` annotations were added, and the try-catch is gone.

I removed the try-catch for a reason. Resilience4j looks at the type of exception a method throws to decide whether it should be retried and whether it should count as a failure for the circuit breaker. If the method catches everything internally and wraps it in a `StorageServiceException`, Resilience4j can't see the original exception type. It has no way to tell an `IOException` from a `BmcException`.

So **the original exception is thrown as is, and the wrapping happens in the fallback.**

```java
private String uploadFallback(String contents, byte[] data, Exception e) {
    meterRegistry.counter("oracle.objectstorage.qr.upload.failed",
            "error", e.getClass().getSimpleName()).increment();

    if (e instanceof CallNotPermittedException) {
        log.warn("서킷 브레이커 OPEN 상태 - Oracle Storage 호출 차단됨: contents={}", contents);
        throw new StorageServiceException(RoomErrorCode.QR_CODE_UPLOAD_FAILED,
                "스토리지 서비스가 일시적으로 사용 불가능합니다. 잠시 후 다시 시도해주세요.");
    }

    log.error("Oracle Object Storage QR 코드 업로드 실패: contents={}, error={}",
            contents, e.getMessage(), e);
    throw new StorageServiceException(RoomErrorCode.QR_CODE_UPLOAD_FAILED,
            "QR 코드 업로드에 실패했습니다. 잠시 후 다시 시도해주세요.", e);
}
```

The fallback branches on `CallNotPermittedException` so that a call blocked by an OPEN circuit and a call that actually failed get different log levels and messages. Being blocked by an open circuit is expected behavior, so it is `warn`. A real upload failure is `error`.

### The full call flow

Here is the whole flow.

```
RoomService.createRoom()
  |
  v
QrCodeService.generateQrCodeAsync()  (@Async)
  |
  v
OracleObjectStorageService.upload()
  |
  v
[CircuitBreaker: oracleStorage]
  |
  +-- OPEN
  |     |
  |     v
  |   uploadFallback()
  |     -> "service temporarily unavailable" exception
  |     -> QrCodeService broadcasts ERROR status
  |
  +-- CLOSED / HALF_OPEN
        |
        v
      [Retry: oracleStorage]
        |
        +-- 1st attempt SUCCESS
        |     -> return QR code URL
        |     -> QrCodeService broadcasts SUCCESS
        |
        +-- 1st attempt FAIL --> wait 500ms --> 2nd attempt
              |
              +-- SUCCESS: return URL
              |
              +-- FAIL: uploadFallback()
                    -> record failure metric
                    -> record failure to CircuitBreaker
                    -> QrCodeService broadcasts ERROR
```

## Testing

### Why I split unit tests and integration tests

I wrote the circuit breaker tests at two levels.

**Unit tests** use the Resilience4j API directly to check how the circuit breaker and retry behave. They test only the Resilience4j logic, with no Spring context. This lets me quickly check the core logic: circuit state transitions, the number of retries, and how each exception type is handled.

**Integration tests** check, inside a real Spring context, that the `@CircuitBreaker` and `@Retry` annotations work through the AOP proxy. Since these are annotations, they do nothing at all if the call doesn't go through the proxy, so this part had to be covered by integration tests.

There was one thing to watch out for in the integration tests. `OracleObjectStorageService` has a `@Profile("!local & !test")` condition, so the bean isn't loaded under the test profile. I registered it manually with `@TestConfiguration`.

```java
@TestConfiguration
static class TestConfig {
    @Bean
    @Primary
    public OracleObjectStorageService oracleObjectStorageService(
            ObjectStorage objectStorage,
            OracleObjectStorageProperties oracleProperties,
            QrProperties qrProperties,
            MeterRegistry meterRegistry
    ) {
        return new OracleObjectStorageService(
            objectStorage, oracleProperties, qrProperties, meterRegistry);
    }
}
```

### The key test case

The most important integration test is "does the fallback throw `StorageServiceException` after the retries fail?"

```java
@Test
@DisplayName("재시도 횟수를 초과하는 지속적인 실패 발생 시, fallback이 StorageServiceException을 던진다")
void 지속적_실패_시_StorageServiceException_발생() {
    when(objectStorage.putObject(any(PutObjectRequest.class)))
            .thenThrow(new BmcException(500, "ServiceCode", "Persistent failure", "requestId"));

    assertThatThrownBy(() ->
        oracleObjectStorageService.upload("test-contents", "test-data".getBytes()))
            .isInstanceOf(StorageServiceException.class)
            .hasMessageContaining("QR 코드 업로드에 실패했습니다");

    // Called maxAttempts (2) times
    verify(objectStorage, times(2)).putObject(any(PutObjectRequest.class));
}
```

This test checks three things: that retry ran maxAttempts (2) times, that the fallback ran, and that the final exception type is `StorageServiceException`.

The fallback on the `@CircuitBreaker` annotation doesn't run in a unit test, so this test can only be an integration test. Annotation-based AOP only works through a Spring proxy.

## Monitoring

If you add a circuit breaker, you need to monitor it. If you can't see the circuit's state, there was little point in adding it.

I exposed `circuitbreakers` and `retries` on the Actuator endpoint.

```yaml
management:
  endpoints:
    web:
      exposure:
        include: "health,info,metrics,prometheus,circuitbreakers,retries"
```

Prometheus metrics are collected automatically as well. Resilience4j is integrated with Micrometer, so circuit breaker state transitions, failure rates, call counts, and so on show up as metrics without extra work. On top of that, I recorded upload successes and failures as custom metrics so they can be checked on a Grafana dashboard.

## Key points

- **Retry**: recovers from transient failures. It shouldn't retry on every exception, though. Use retryExceptions to limit clearly what gets retried.
- **Circuit Breaker**: protects resources during a sustained outage. Set slidingWindowSize and failureRateThreshold to match the service's traffic pattern.
- **aspect-order**: the CircuitBreaker has to sit outside Retry. This prevents useless retries while the circuit is open.
- **Wrap exceptions in the fallback**: throw the original exception as is so Resilience4j can judge the exception type correctly. Do the wrapping in one place, the fallback.
- **Unit tests + integration tests**: check the Resilience4j logic with unit tests and the annotation-based AOP behavior with integration tests. You need both.
