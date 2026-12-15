---
title: Understanding DispatcherServlet in Spring MVC
date: 2025-04-15 09:44:21
updated: 2025-07-10 15:54:49
publish: true
tags:
  - spring
series: 
---


## Preview
![[overview.jpg]]
## DispatcherServlet

According to the [official documentation](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-servlet.html), Spring MVC, like many other web frameworks, is built around the Front Controller Pattern.

First, **what is the Front Controller Pattern?** It is a design where every request coming into the application is gathered at a single entry point and handled there. More concretely, instead of a LoginServlet handling login and a SignupServlet handling sign-up, one common module handles both.

Then **what is a Servlet?** A Servlet is an object that takes a web request and produces a dynamic web page or data. For now I'll just think of it as a server-side component written in Java and move on.

**DispatcherServlet is itself built by extending Servlet, and it is what receives every request.** The actual processing after that is split across several delegate components.

delegate components
- Handler Mapping
- Handler Adapter
- View Resolver
- Exception Handler
- etc...

## Spring MVC's internal request handling flow
1. DispatcherServlet receives a Request from the client.
2. It uses HandlerMapping to find the Controller that matches the Request.
3. It finds a HandlerAdapter that can pass the Request to the Controller and hands it over.
4. The HandlerAdapter calls the Controller method.
5. The return value (Response) is passed back to the HandlerAdapter.
6. Depending on the return value, it may be wrapped in a ResponseEntity, and a different Converter runs depending on the format.
	- If the return value is a view name, it is rendered through a ViewResolver
	- If the return value is data (json), it is wrapped in a ResponseEntity and an HttpMessageConverter runs
		- For a plain string, StringHttpMessageConverter
		- For an object, MappingJackson2HttpMessageConverter
## Deep dive into the workflow
![[diagram.png]]
DispatcherServlet sits in the class hierarchy shown above, so the method that runs at each step lives in a different class. Let's look at each step more closely.

### 1. DispatcherServlet receives a Request from the client.
A request coming in from outside is handled by the service method implemented in HttpServlet.
```java
public abstract class HttpServlet extends GenericServlet {

	public void service(ServletRequest req, ServletResponse res) throws ServletException, IOException {  
	    HttpServletRequest request;  
	    HttpServletResponse response;  
	    try {  
	        request = (HttpServletRequest)req;  
	        response = (HttpServletResponse)res;  
	    } catch (ClassCastException var6) {  
	        throw new ServletException(lStrings.getString("http.non_http"));  
	    }  
	  
	    this.service(request, response);  
	}
}
```
This method casts the ServletRequest and ServletResponse it received into HttpServletRequest and HttpServletResponse, and then calls service again. The service method called at that point looks like this.
```java
public abstract class HttpServlet extends GenericServlet {

	protected void service(HttpServletRequest req, HttpServletResponse resp) throws ServletException, IOException {  
	    String method = req.getMethod();  
	    if (method.equals("GET")) {  
	        long lastModified = this.getLastModified(req);  
	        if (lastModified == -1L) {  
	            this.doGet(req, resp);  
	        } else {  
	            long ifModifiedSince;  
	            try {  
	                ifModifiedSince = req.getDateHeader("If-Modified-Since");  
	            } catch (IllegalArgumentException var9) {  
	                ifModifiedSince = -1L;  
	            }  
	  
	            if (ifModifiedSince < lastModified / 1000L * 1000L) {  
	                this.maybeSetLastModified(resp, lastModified);  
	                this.doGet(req, resp);  
	            } else {  
	                resp.setStatus(304);  
	            }  
	        }  
	    } else if (method.equals("HEAD")) {  
	        long lastModified = this.getLastModified(req);  
	        this.maybeSetLastModified(resp, lastModified);  
	        this.doHead(req, resp);  
	    } else if (method.equals("POST")) {  
	        this.doPost(req, resp);  
	    } else if (method.equals("PUT")) {  
	        this.doPut(req, resp);  
	    } else if (method.equals("DELETE")) {  
	        this.doDelete(req, resp);  
	    } else if (method.equals("OPTIONS")) {  
	        this.doOptions(req, resp);  
	    } else if (method.equals("TRACE")) {  
	        this.doTrace(req, resp);  
	    } else {  
	        String errMsg = lStrings.getString("http.method_not_implemented");  
	        Object[] errArgs = new Object[1];  
	        errArgs[0] = method;  
	        errMsg = MessageFormat.format(errMsg, errArgs);  
	        resp.sendError(501, errMsg);  
	    }  
	}
}
```
It calls the matching doX method for each kind of incoming Request. The doX methods that actually get called are the ones implemented in the child class, FrameworkServlet.

```java
public abstract class FrameworkServlet extends HttpServletBean implements ApplicationContextAware {

	@Override  
	protected final void doGet(HttpServletRequest request, HttpServletResponse response)  
	       throws ServletException, IOException {  
	  
	    processRequest(request, response);  
	}  
	  
	@Override  
	protected final void doPost(HttpServletRequest request, HttpServletResponse response)  
	       throws ServletException, IOException {  
	  
	    processRequest(request, response);  
	}  
	  
	@Override  
	protected final void doPut(HttpServletRequest request, HttpServletResponse response)  
	       throws ServletException, IOException {  
	  
	    processRequest(request, response);  
	}
	// ... other doX methods
}
```
The doX methods turned out to do very little; processRequest does the actual work for the Request.
```java
public abstract class FrameworkServlet extends HttpServletBean implements ApplicationContextAware {

	protected final void processRequest(HttpServletRequest request, HttpServletResponse response)  
       throws ServletException, IOException {  
  
    // ...  
  
	    try {  
	       doService(request, response);  
	    }  
	    catch (ServletException | IOException ex) {  
	       failureCause = ex;  
	       throw ex;  
	    }  
	    catch (Throwable ex) {  
	       failureCause = ex;  
	       throw new ServletException("Request processing failed: " + ex, ex);  
	    }  
	  
	    // ...
	}
}
```
processRequest calls doService internally, and that method is implemented in DispatcherServlet, a child class of FrameworkServlet.
```java
public class DispatcherServlet extends FrameworkServlet {
    
    @Override
    protected void doService(HttpServletRequest request, HttpServletResponse response) throws Exception {
        logRequest(request);

        // ...

        try {
            doDispatch(request, response);
        } finally {
            // ...
        }
    }

    // ...

}
```
This in turn calls doDispatch, so let's look at it more closely.
```java
public class DispatcherServlet extends FrameworkServlet {
    
    protected void doDispatch(HttpServletRequest request, HttpServletResponse response) throws Exception {  
    HttpServletRequest processedRequest = request;  
    HandlerExecutionChain mappedHandler = null;  
    boolean multipartRequestParsed = false;  
  
    WebAsyncManager asyncManager = WebAsyncUtils.getAsyncManager(request);  
  
    try {  
       ModelAndView mv = null;  
       Exception dispatchException = null;  
  
       try {  
          processedRequest = checkMultipart(request);  
          multipartRequestParsed = (processedRequest != request);  
  
          // Determine handler for the current request.  
          mappedHandler = getHandler(processedRequest);  
          if (mappedHandler == null) {  
             noHandlerFound(processedRequest, response);  
             return;  
          }  
  
          // Determine handler adapter for the current request.  
          HandlerAdapter ha = getHandlerAdapter(mappedHandler.getHandler());  
  
          // Process last-modified header, if supported by the handler.  
          String method = request.getMethod();  
          boolean isGet = HttpMethod.GET.matches(method);  
          if (isGet || HttpMethod.HEAD.matches(method)) {  
             long lastModified = ha.getLastModified(request, mappedHandler.getHandler());  
             if (new ServletWebRequest(request, response).checkNotModified(lastModified) && isGet) {  
                return;  
             }  
          }  
  
          if (!mappedHandler.applyPreHandle(processedRequest, response)) {  
             return;  
          }  
  
          // Actually invoke the handler.  
          mv = ha.handle(processedRequest, response, mappedHandler.getHandler());  
  
          if (asyncManager.isConcurrentHandlingStarted()) {  
             return;  
          }  
  
          applyDefaultViewName(processedRequest, mv);  
          mappedHandler.applyPostHandle(processedRequest, response, mv);  
       }  
       catch (Exception ex) {  
          dispatchException = ex;  
       }  
       catch (Throwable err) {  
          // As of 4.3, we're processing Errors thrown from handler methods as well,  
          // making them available for @ExceptionHandler methods and other scenarios.          dispatchException = new ServletException("Handler dispatch failed: " + err, err);  
       }  
       processDispatchResult(processedRequest, response, mappedHandler, mv, dispatchException);  
    }  
    catch (Exception ex) {  
       triggerAfterCompletion(processedRequest, response, mappedHandler, ex);  
    }  
    catch (Throwable err) {  
       triggerAfterCompletion(processedRequest, response, mappedHandler,  
             new ServletException("Handler processing failed: " + err, err));  
    }  
    finally {  
       if (asyncManager.isConcurrentHandlingStarted()) {  
          // Instead of postHandle and afterCompletion  
          if (mappedHandler != null) {  
             mappedHandler.applyAfterConcurrentHandlingStarted(processedRequest, response);  
          }  
          asyncManager.setMultipartRequestParsed(multipartRequestParsed);  
       }  
       else {  
          // Clean up any resources used by a multipart request.  
          if (multipartRequestParsed || asyncManager.isMultipartRequestParsed()) {  
             cleanupMultipart(processedRequest);  
          }  
       }  
    }  
}
}
```
The doDispatch method does a lot.

First it does the handler mapping, then it looks up the HandlerAdapter that will handle it. After that it finds the controller and runs its methods.
### 2. It uses HandlerMapping to find the Controller that matches the Request.
To recap, so far DispatcherServlet has received the Request and gone through several methods to reach doDispatch. Now DispatcherServlet needs to find, among the controllers the developer wrote, the one that can handle the request, and call a method on that object. HandlerMapping is what finds that controller.

Below is a part of the code above, copied as is.
```java
protected void doDispatch(HttpServletRequest request, HttpServletResponse response) throws Exception {  
	// ...
	
	// Determine handler for the current request.  
	mappedHandler = getHandler(processedRequest);  
	if (mappedHandler == null) {  
		 noHandlerFound(processedRequest, response);  
		 return;  
	} 

	// ...
}

@Nullable  
protected HandlerExecutionChain getHandler(HttpServletRequest request) throws Exception {  
    if (this.handlerMappings != null) {  
       for (HandlerMapping mapping : this.handlerMappings) {  
          HandlerExecutionChain handler = mapping.getHandler(request);  
          if (handler != null) {  
             return handler;  
          }  
       }  
    }  
    return null;  
}
```
This code finds the HandlerExecutionChain (mappedHandler) that matches the request.

Here is how it finds it.

RequestMappingHandlerMapping finds every controller annotated with @Controller and keeps them in its fields. The class has a field Map<String, Predicate<>> pathPrefixes, where the key holds the request information and the value holds the target that will handle it.

The target is a HandlerMethod object that holds the controller and the method. When it looks up the value in the Map with the request information and returns it, it wraps it in a HandlerExecutionChain.

A HandlerExecutionChain consists of the handler that actually handles the HTTP request (the controller method) and the interceptors that can do things like authentication and logging before and after the handler.
### 3. It finds a HandlerAdapter that can pass the Request to the Controller and hands it over.
```java
protected void doDispatch(HttpServletRequest request, HttpServletResponse response) throws Exception {  

	// ...
	
	// Determine handler adapter for the current request.  
	HandlerAdapter ha = getHandlerAdapter(mappedHandler.getHandler());  

	// ...
}

protected HandlerAdapter getHandlerAdapter(Object handler) throws ServletException {  
    if (this.handlerAdapters != null) {  
       for (HandlerAdapter adapter : this.handlerAdapters) {  
          if (adapter.supports(handler)) {  
             return adapter;  
          }  
       }  
    }  
    throw new ServletException("No adapter for handler [" + handler +  
          "]: The DispatcherServlet configuration needs to include a HandlerAdapter that supports this handler");  
}
```
The HandlerExecutionChain holds the handler that matches the request, and the HandlerAdapter is looked up with it as shown above.
### 4. The HandlerAdapter calls the Controller method.
While processing the HandlerExecutionChain, the HandlerAdapter manages the interceptors internally and runs the common pre and post processing. For example, before the controller method is called, the right parameters have to be created and passed in, and after the call, a message converter has to find the body of the ResponseEntity and do things like JSON serialization.

Let's look at the code where the HandlerAdapter makes the call.
```java
protected void doDispatch(HttpServletRequest request, HttpServletResponse response) throws Exception {  

	// ...
	
	// Actually invoke the handler.  
	mv = ha.handle(processedRequest, response, mappedHandler.getHandler()); 

	// ...
}
```
The kind of HandlerAdapter depends on the kind of request. As an example, here is the code of RequestMappingHandlerAdapter, which handles controllers annotated with @Controller.
```java
public abstract class AbstractHandlerMethodAdapter extends WebContentGenerator implements HandlerAdapter, Ordered {

	@Override  
	@Nullable  
	public final ModelAndView handle(HttpServletRequest request, HttpServletResponse response, Object handler) throws Exception {  
	    return handleInternal(request, response, (HandlerMethod) handler);  
	}
}

public class RequestMappingHandlerAdapter extends AbstractHandlerMethodAdapter {

	@Override  
	@Nullable  
	protected ModelAndView handleInternal(HttpServletRequest request,  
	       HttpServletResponse response, HandlerMethod handlerMethod) throws Exception {  
	  
	    ModelAndView mav;  
	    checkRequest(request);  
	  
	    // Execute invokeHandlerMethod in synchronized block if required.  
	    if (this.synchronizeOnSession) {  
	       HttpSession session = request.getSession(false);  
	       if (session != null) {  
	          Object mutex = WebUtils.getSessionMutex(session);  
	          synchronized (mutex) {  
	             mav = invokeHandlerMethod(request, response, handlerMethod);  
	          }  
	       }  
	       else {  
	          // No HttpSession available -> no mutex necessary  
	          mav = invokeHandlerMethod(request, response, handlerMethod);  
	       }  
	    }  
	    // ...
	    return mav;  
	}
}
```
Here too, the part to look at is the call to invokeHandlerMethod. That call is how the request gets delegated to the controller.
```java
public class RequestMappingHandlerAdapter extends AbstractHandlerMethodAdapter {

	@Nullable  
	protected ModelAndView invokeHandlerMethod(HttpServletRequest request,  
	       HttpServletResponse response, HandlerMethod handlerMethod) throws Exception {  
	  
	    // ...
	  
	    ServletWebRequest webRequest = (asyncWebRequest instanceof ServletWebRequest ?  
	          (ServletWebRequest) asyncWebRequest : new ServletWebRequest(request, response));  
	  
	    WebDataBinderFactory binderFactory = getDataBinderFactory(handlerMethod);  
	    ModelFactory modelFactory = getModelFactory(handlerMethod, binderFactory);  
	  
	    ServletInvocableHandlerMethod invocableMethod = createInvocableHandlerMethod(handlerMethod);  
	    if (this.argumentResolvers != null) {  
	       invocableMethod.setHandlerMethodArgumentResolvers(this.argumentResolvers);  
	    }  
	    if (this.returnValueHandlers != null) {  
	       invocableMethod.setHandlerMethodReturnValueHandlers(this.returnValueHandlers);  
	    }  
	    
	    // ...	  
	    
	    invocableMethod.invokeAndHandle(webRequest, mavContainer);  

		// ...
	  
	    return getModelAndView(mavContainer, modelFactory, webRequest);  
	}
}
```
Earlier I said the HandlerExecutionChain does pre and post processing through interceptors. In this code, an ArgumentResolver shows up for the controller's parameters and a ReturnValueHandler for the return value.

So the controller method's arguments come from the ArgumentResolver, and the controller method's return value is handled by the ReturnValueHandler.

Once the setup is done, invokeAndHandle is called, and inside it invokeForRequest runs.
```java
public class ServletInvocableHandlerMethod extends InvocableHandlerMethod {
	
	public void invokeAndHandle(ServletWebRequest webRequest, ModelAndViewContainer mavContainer,  
	       Object... providedArgs) throws Exception {  
	  
	    Object returnValue = invokeForRequest(webRequest, mavContainer, providedArgs);  
	    
	    // ...
	    
	    try {  
	       this.returnValueHandlers.handleReturnValue(  
	             returnValue, getReturnValueType(returnValue), mavContainer, webRequest);  
	    }  
	    catch (Exception ex) {  
	       // ...
	       throw ex;  
	    }  
	}
}

public class InvocableHandlerMethod extends HandlerMethod {
	
	@Nullable  
	public Object invokeForRequest(NativeWebRequest request, @Nullable ModelAndViewContainer mavContainer, Object... providedArgs) throws Exception {  
	    Object[] args = this.getMethodArgumentValues(request, mavContainer, providedArgs);  
	    // ...
		Object returnValue = this.doInvoke(args);
	    return returnValue;  
	}
}
```
The important part here is how the argument values are obtained. The annotations we use are processed in getMethodArgumentValues, and doInvoke calls the controller method with the values built there.
```java
public class InvocableHandlerMethod extends HandlerMethod {
	
	@Nullable  
	protected Object doInvoke(Object... args) throws Exception {  
	    Method method = this.getBridgedMethod();  
	  
	    try {  
	        if (KotlinDetector.isKotlinReflectPresent()) {  
	            // ...
	        }  
	  
	        return method.invoke(this.getBean(), args);  
	    } catch (IllegalArgumentException var8) {  
	        // ...
	    } 
	    return method.invoke(this.getBean(), args);
    }
}
```
It gets the controller's method object through Java reflection, and then method.invoke(this.getBean(), args) delegates to the actual controller.

### 5. The return value (Response) is passed back to the HandlerAdapter.
Then we return to the invokeAndHandle method of ServletInvocableHandlerMethod.

```java
public class ServletInvocableHandlerMethod extends InvocableHandlerMethod {
	
		public void invokeAndHandle(ServletWebRequest webRequest, ModelAndViewContainer mavContainer,  
	       Object... providedArgs) throws Exception {  
	  
	    Object returnValue = invokeForRequest(webRequest, mavContainer, providedArgs);  
	    
	    // ...
	    
	    try {  
	       this.returnValueHandlers.handleReturnValue(  
	             returnValue, getReturnValueType(returnValue), mavContainer, webRequest);  
	    }  
	    catch (Exception ex) {  
	       // ...
	       throw ex;  
	    }  
	}
}
```
When the controller logic finishes, its return value is stored in returnValue. After that, the ReturnValueHandler does the post processing.
### 6. Depending on the return value, it may be wrapped in a ResponseEntity, and a different Converter runs depending on the format.
```java
public class HandlerMethodReturnValueHandlerComposite implements HandlerMethodReturnValueHandler {
	public void handleReturnValue(@Nullable Object returnValue, MethodParameter returnType, ModelAndViewContainer mavContainer, NativeWebRequest webRequest) throws Exception {  
	    HandlerMethodReturnValueHandler handler = this.selectHandler(returnValue, returnType);  
	    if (handler == null) {  
	        throw new IllegalArgumentException("Unknown return value type: " + returnType.getParameterType().getName());  
	    } else {  
	        handler.handleReturnValue(returnValue, returnType, mavContainer, webRequest);  
	    }  
	}
}
```
The HandlerMethodReturnValueHandler implementation is chosen based on what is returned. For example, when a ResponseEntity object is returned, HttpEntityMethodProcessor is used.
```java
public class HttpEntityMethodProcessor extends AbstractMessageConverterMethodProcessor {
	@Override  
	public void handleReturnValue(@Nullable Object returnValue, MethodParameter returnType,  
	       ModelAndViewContainer mavContainer, NativeWebRequest webRequest) throws Exception {  
	  
	    mavContainer.setRequestHandled(true);  
	    if (returnValue == null) {  
	       return;  
	    }  
	  
	    ServletServerHttpRequest inputMessage = createInputMessage(webRequest);  
	    ServletServerHttpResponse outputMessage = createOutputMessage(webRequest);  
	  
	    HttpEntity<?> httpEntity;  
	    if (returnValue instanceof ErrorResponse response) {  
	       httpEntity = new ResponseEntity<>(response.getBody(), response.getHeaders(), response.getStatusCode());  
	    }  
	    else if (returnValue instanceof ProblemDetail detail) {  
	       httpEntity = ResponseEntity.of(detail).build();  
	    }  
	    else {  
	       Assert.isInstanceOf(HttpEntity.class, returnValue);  
	       httpEntity = (HttpEntity<?>) returnValue;  
	    }  
	  
	    // ... 
	  
	    // Try even with null body. ResponseBodyAdvice could get involved.  
	    writeWithMessageConverters(httpEntity.getBody(), returnType, inputMessage, outputMessage);  
	  
	    // Ensure headers are flushed even if no body was written.  
	    outputMessage.flush();  
	}
}
```
This method checks whether the type can be written as a response, and lets the response be handled with a suitable Converter.
```java
public abstract class AbstractMessageConverterMethodProcessor extends AbstractMessageConverterMethodArgumentResolver  
       implements HandlerMethodReturnValueHandler {

	protected <T> void writeWithMessageConverters(@Nullable T value, MethodParameter returnType,  
       ServletServerHttpRequest inputMessage, ServletServerHttpResponse outputMessage)  
       throws IOException, HttpMediaTypeNotAcceptableException, HttpMessageNotWritableException {  
  
	    // ...
	  
	    if (isResourceType(value, returnType)) {  
	       outputMessage.getHeaders().set(HttpHeaders.ACCEPT_RANGES, "bytes");  
	       if (value != null && inputMessage.getHeaders().getFirst(HttpHeaders.RANGE) != null &&  
	             outputMessage.getServletResponse().getStatus() == 200) {  
	          Resource resource = (Resource) value;  
	          try {  
	             List<HttpRange> httpRanges = inputMessage.getHeaders().getRange();  
	             outputMessage.getServletResponse().setStatus(HttpStatus.PARTIAL_CONTENT.value());  
	             body = HttpRange.toResourceRegions(httpRanges, resource);  
	             valueType = body.getClass();  
	             targetType = RESOURCE_REGION_LIST_TYPE;  
	          }  
	          catch (IllegalArgumentException ex) {  
	             outputMessage.getHeaders().set(HttpHeaders.CONTENT_RANGE, "bytes */" + resource.contentLength());  
	             outputMessage.getServletResponse().setStatus(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE.value());  
	          }  
	       }  
	    }
	}
	
	// ...

	if (selectedMediaType != null) {  
		selectedMediaType = selectedMediaType.removeQualityValue();  
	  
	    ResolvableType targetResolvableType = null;  
	    for (HttpMessageConverter converter : this.messageConverters) {  
	       ConverterType converterTypeToUse = null;  
	       if (converter instanceof GenericHttpMessageConverter genericConverter) {  
	          if (genericConverter.canWrite(targetType, valueType, selectedMediaType)) {  
	             converterTypeToUse = ConverterType.GENERIC;  
	          }  
	       }  
	       else if (converter instanceof SmartHttpMessageConverter smartConverter) {  
	          targetResolvableType = getNestedTypeIfNeeded(ResolvableType.forMethodParameter(returnType));  
	          if (smartConverter.canWrite(targetResolvableType, valueType, selectedMediaType)) {  
	             converterTypeToUse = ConverterType.SMART;  
	          }  
	       }  
	       else if (converter.canWrite(valueType, selectedMediaType)){  
	          converterTypeToUse = ConverterType.BASE;  
	       }  
	       if (converterTypeToUse != null) {  
	          body = getAdvice().beforeBodyWrite(body, returnType, selectedMediaType,  
	                (Class<? extends HttpMessageConverter<?>>) converter.getClass(), inputMessage, outputMessage);  
	          if (body != null) {  
	             Object theBody = body;  
	             LogFormatUtils.traceDebug(logger, traceOn ->  
	                   "Writing [" + LogFormatUtils.formatValue(theBody, !traceOn) + "]");  
	             addContentDispositionHeader(inputMessage, outputMessage);  
	             switch (converterTypeToUse) {  
	                case BASE -> converter.write(body, selectedMediaType, outputMessage);  
	                case GENERIC -> ((GenericHttpMessageConverter) converter).write(body, targetType, selectedMediaType, outputMessage);  
	                case SMART -> ((SmartHttpMessageConverter) converter).write(body, targetResolvableType, selectedMediaType, outputMessage, null);  
	             }  
	          }  
	          else {  
	             if (logger.isDebugEnabled()) {  
	                logger.debug("Nothing to write: null body");  
	             }  
	          }  
	          return;  
	       }  
	    }  
	}
	
	// ...
	
}
```

## Summary (by ChatGPT)
Here is the processing flow of Spring MVC's `DispatcherServlet` as a list:
1. **DispatcherServlet**:
	- Handles client requests at a central point
	- Processes requests using delegate components such as `HandlerMapping`, `HandlerAdapter`, and `ReturnValueHandler`
2. **HandlerExecutionChain**:
    - Manages the actual handler (controller method) and the interceptors that run before and after it
    - Finds the handler and interceptors that match the request and runs the pre and post processing
3. **HandlerMapping**:
    - Finds and returns the controller that matches the request
4. **HandlerAdapter**:
    - The adapter that calls the controller method
    - Handles parameters with the right `ArgumentResolver` and the return value with a `ReturnValueHandler`
5. **ArgumentResolver**:
    - Creates the parameter values for the controller method and passes them in
6. **ReturnValueHandler**:
    - Handles the return value of the controller method
    - Serializes it using a message converter suited to the return value
7. **MessageConverter**:
    - Serializes the return value and sends it to the client
    - e.g. `StringHttpMessageConverter`, `MappingJackson2HttpMessageConverter`
8. **Final handling**:
    - If the return value is a `ResponseEntity`, it is serialized with a suitable `HttpMessageConverter` and the response is handled
