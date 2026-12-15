---
title: How Spring injects HttpSession
date: 2025-05-10 09:44:21
updated: 2025-08-20 09:30:35
publish: true
tags:
  - spring
series: 
---
In the last post I studied DispatcherServlet, and these days I'm learning how login works. While going through session login, I ran into a piece of code that made me wonder how it worked, so in this post I want to look at the sequence of things that happen inside Spring when this code runs.

## The question
```java
// Session-related part of the cholog spring-auth-1 code

@PostMapping("/login/session")  
public ResponseEntity<Void> sessionLogin(HttpServletRequest request, HttpSession session) {  
    final Map<String, String[]> paramMap = request.getParameterMap();  
    String email = paramMap.get(USERNAME_FIELD)[0];  
    String password = paramMap.get(PASSWORD_FIELD)[0];  
  
    if (authService.checkInvalidLogin(email, password)) {  
        throw new AuthorizationException();  
    }  
  
    session.setAttribute(SESSION_KEY, email);  
  
    return ResponseEntity.ok().build();  
}  
  
@GetMapping("/members/me/session")  
public ResponseEntity<MemberResponse> findMyInfo(HttpSession session) {  
    String email = (String) session.getAttribute(SESSION_KEY);  
    MemberResponse member = authService.findMember(email);  
    return ResponseEntity.ok().body(member);  
}
```
```java
@Test  
void sessionLogin() {  
    String cookie = RestAssured  
            .given().log().all()  
            .param(USERNAME_FIELD, EMAIL)  
            .param(PASSWORD_FIELD, PASSWORD)  
            .when().post("/login/session")  
            .then().log().all()  
            .extract()  
            .header("Set-Cookie").split(";")[0];  
  
    MemberResponse member = RestAssured  
            .given().log().all()  
            .header("Cookie", cookie)  
            .accept(MediaType.APPLICATION_JSON_VALUE)  
            .when().get("/members/me/session")  
            .then().log().all()  
            .statusCode(HttpStatus.OK.value()).extract().as(MemberResponse.class);  
  
    assertThat(member.getEmail()).isEqualTo(EMAIL);  
}
```
The test code only passes an email and a password as parameters, yet the controller's PostMapping method takes a session in addition to the request, and calls `session.setAttribute(SESSION_KEY, email)` inside the method. 

Who is putting the session into the method's parameters?

## The core flow of Spring MVC
As I covered in [[spring_mvc_dispatcherservlet]], parameters are handled by one kind of ArgumentResolver. When Spring MVC runs a controller method, it actually walks through a list of HandlerMethodArgumentResolvers to handle the parameters.

The detailed flow looks like this.
```scss
DispatcherServlet
 └── HandlerAdapter
      └── InvocableHandlerMethod
           └── HandlerMethodArgumentResolverComposite
                └── supportsParameter() called on each ArgumentResolver

```

In code, the call looks like this.
```java
// Inside InvocableHandlerMethod.class

protected Object[] getMethodArgumentValues(NativeWebRequest request, @Nullable ModelAndViewContainer mavContainer, Object... providedArgs) throws Exception {  
    MethodParameter[] parameters = this.getMethodParameters();  
    if (ObjectUtils.isEmpty(parameters)) {  
        return EMPTY_ARGS;  
    } else {  
        Object[] args = new Object[parameters.length];  
  
        for(int i = 0; i < parameters.length; ++i) {  
            MethodParameter parameter = parameters[i];  
            parameter.initParameterNameDiscovery(this.parameterNameDiscoverer);  
            args[i] = findProvidedArgument(parameter, providedArgs);  
            if (args[i] == null) {  
                if (!this.resolvers.supportsParameter(parameter)) {  
                    throw new IllegalStateException(formatArgumentError(parameter, "No suitable resolver"));  
                }  
  
                try {  
                    args[i] = this.resolvers.resolveArgument(parameter, mavContainer, request, this.dataBinderFactory);  
                } catch (Exception var10) {  
                    if (logger.isDebugEnabled()) {  
                        String exMsg = var10.getMessage();  
                        if (exMsg != null && !exMsg.contains(parameter.getExecutable().toGenericString())) {  
                            logger.debug(formatArgumentError(parameter, exMsg));  
                        }  
                    }  
  
                    throw var10;  
                }  
            }  
        }  
  
        return args;  
    }  
}
```
The resolver that supports the HttpSession type here is ServletRequestMethodArgumentResolver.

## What does an ArgumentResolver do?
```java
public interface HandlerMethodArgumentResolver {  
    boolean supportsParameter(MethodParameter parameter);  
  
    @Nullable  
    Object resolveArgument(MethodParameter parameter, @Nullable ModelAndViewContainer mavContainer, NativeWebRequest webRequest, @Nullable WebDataBinderFactory binderFactory) throws Exception;  
}
```

An ArgumentResolver decides whether it supports a given parameter, and converts it.

### And ServletRequestMethodArgumentResolver in particular?
```java
// ServletRequestMethodArgumentResolver.class

public boolean supportsParameter(MethodParameter parameter) {  
    Class<?> paramType = parameter.getParameterType();  
    return WebRequest.class.isAssignableFrom(paramType) ||
    ServletRequest.class.isAssignableFrom(paramType) ||   
    MultipartRequest.class.isAssignableFrom(paramType) ||
    HttpSession.class.isAssignableFrom(paramType) ||
    PushBuilder.class.isAssignableFrom(paramType) ||
    Principal.class.isAssignableFrom(paramType) &&
    !parameter.hasParameterAnnotations() ||
    InputStream.class.isAssignableFrom(paramType) ||
    Reader.class.isAssignableFrom(paramType) || 
    HttpMethod.class == paramType || 
    Locale.class == paramType || 
    TimeZone.class == paramType || 
    ZoneId.class == paramType;  
}

@Nullable  
private Object resolveArgument(Class<?> paramType, HttpServletRequest request) throws IOException {  
    if (HttpSession.class.isAssignableFrom(paramType)) {  
        HttpSession session = request.getSession();  
        if (session != null && !paramType.isInstance(session)) {  
            String var13 = paramType.getName();  
            throw new IllegalStateException("Current session is not of type [" + var13 + "]: " + session);  
        } else {  
            return session;  
        }
	}
	// ...
}
```

Now back to the original code.
```java
@PostMapping("/login/session")  
public ResponseEntity<Void> sessionLogin(HttpServletRequest request, HttpSession session) {  
    final Map<String, String[]> paramMap = request.getParameterMap();  
    String email = paramMap.get(USERNAME_FIELD)[0];  
    String password = paramMap.get(PASSWORD_FIELD)[0];  
  
    if (authService.checkInvalidLogin(email, password)) {  
        throw new AuthorizationException();  
    }  
  
    session.setAttribute(SESSION_KEY, email);  
  
    return ResponseEntity.ok().build();  
}  
```
Because the method takes an HttpSession as a parameter, ServletRequestMethodArgumentResolver.resolveArgument can return the session for it.

## Bonus
### Is there a performance issue?
Q. I said that when Spring MVC runs a controller method, it walks through a list of HandlerMethodArgumentResolvers to handle the parameters. If there are a lot of HandlerMethodArgumentResolvers, wouldn't searching them every time cause a performance problem?

A. Spring already takes care of this.
HandlerMethodArgumentResolverComposite keeps cached results in one of its fields.

```java
public class HandlerMethodArgumentResolverComposite implements HandlerMethodArgumentResolver {
	private final Map<MethodParameter, HandlerMethodArgumentResolver> argumentResolverCache;
	// ...
}
```
